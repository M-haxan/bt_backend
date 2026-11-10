'use strict';
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const catchAsync = require('../middleware/asyncHandler');
const httpError = require('../utils/httpError');
const { runInTransaction } = require('../utils/withTransaction');
const { recalculateCustomer, assertAccountSane } = require('../services/accountingService');

// POST /api/payments/:id/void (admin only)
const voidPayment = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { reason } = req.body;

    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3 || cleanReason.length > 300) {
        throw httpError(400, 'A void reason between 3 and 300 characters is required');
    }

    const payment = await Payment.findById(id);
    if (!payment) {
        throw httpError(404, 'Payment not found');
    }

    if (payment.status === 'voided') {
        throw httpError(400, 'Payment is already voided');
    }

    if (payment.kind === 'credit_applied' || payment.kind === 'credit_created') {
        throw httpError(400, 'Credit movements cannot be directly voided. Void the cash payment that created the balance instead.');
    }

    const result = await runInTransaction(async (session) => {
        payment.status = 'voided';
        payment.voidedAt = new Date();
        payment.voidedBy = {
            userType: req.user.role || 'admin',
            workerId: req.user.role === 'worker' ? req.user._id : null,
            name: req.user.name || 'Admin'
        };
        payment.voidReason = cleanReason;
        await payment.save({ session });

        const state = await recalculateCustomer(payment.customer, session);
        assertAccountSane(state);

        await AuditLog.create(
            [
                {
                    action: 'payment.void',
                    entityType: 'Payment',
                    entityId: payment._id,
                    customer: payment.customer,
                    before: { status: 'active' },
                    after: { status: 'voided' },
                    reason: cleanReason,
                    by: {
                        userType: req.user.role || 'admin',
                        id: req.user._id,
                        name: req.user.name || 'Admin'
                    }
                }
            ],
            { session }
        );

        return { payment, account: state };
    });

    res.status(200).json({
        message: 'Payment voided successfully',
        payment: result.payment,
        account: result.account
    });
});

module.exports = { voidPayment };

