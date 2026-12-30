'use strict';
const mongoose = require('mongoose');

// Cash semantics (needed by Phase 4): cash-in = active receipt; cash-out = active refund; credit_applied and credit_created are NOT cash.
const paymentSchema = new mongoose.Schema({
    customer: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Customer',
        required: true,
        index: true
    },
    order: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Order',
        default: null,
        index: true
    },
    kind: {
        type: String,
        enum: ['receipt', 'refund', 'credit_applied', 'credit_created'],
        required: true
    },
    applyTo: {
        type: String,
        enum: ['order', 'opening', 'credit'],
        required: true
    },
    amount: {
        type: Number,
        required: true,
        min: 0.01,
        max: 10000000
    },
    method: {
        type: String,
        enum: ['Cash', 'Bank Transfer', 'JazzCash', 'EasyPaisa', 'Card', 'Cheque', 'Other', 'Credit'],
        default: 'Cash'
    },
    source: {
        type: String,
        enum: ['booking', 'advance', 'delivery', 'settlement', 'cancel', 'refund', 'credit', 'migration'],
        required: true
    },
    date: {
        type: Date,
        default: Date.now
    },
    seq: {
        type: Number,
        required: true,
        unique: true
    },
    receiptNumber: {
        type: String,
        required: true
    },
    note: {
        type: String,
        maxlength: 300,
        default: ''
    },
    status: {
        type: String,
        enum: ['active', 'voided'],
        default: 'active'
    },
    voidedAt: {
        type: Date,
        default: null
    },
    voidedBy: {
        userType: { type: String },
        workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
        name: { type: String }
    },
    voidReason: {
        type: String,
        default: null
    },
    createdBy: {
        userType: { type: String, enum: ['admin', 'worker'], default: 'admin' },
        workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
        name: { type: String, default: 'Admin' }
    }
}, { timestamps: true });

// Enforce business rules before validation
paymentSchema.pre('validate', function () {
    if (this.amount != null) {
        this.amount = Math.round((Number(this.amount) || 0) * 100) / 100;
    }

    if (this.seq != null && !this.receiptNumber) {
        this.receiptNumber = 'RCT-' + String(this.seq).padStart(6, '0');
    }

    if (this.applyTo === 'order' || this.kind === 'credit_created') {
        if (!this.order) {
            throw new Error('Order is required when applyTo is "order" or kind is "credit_created"');
        }
    } else {
        this.order = null;
    }

    if (this.kind === 'credit_applied' || this.kind === 'credit_created') {
        this.method = 'Credit';
    } else if (this.method === 'Credit') {
        throw new Error('Method "Credit" is only allowed for credit_applied and credit_created kinds');
    }
});

paymentSchema.index({ customer: 1, date: 1 });
paymentSchema.index({ status: 1, kind: 1, date: 1 });

module.exports = mongoose.model('Payment', paymentSchema);

