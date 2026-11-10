const express = require('express');
const router = express.Router();
const {
    createCustomer,
    getCustomers,
    getCustomerById,
    getCustomerDues,
    getCustomerProfile,
    updateCustomer,
    deleteCustomer,
    updateMeasurements,
    deleteMeasurementCategory,
    getCustomerLedger,
    settleCustomerKhata,
    applyCustomerCredit,
    refundCustomerCredit,
    updateLegacyBalance,
    getCustomerKhataBalance
} = require('../controllers/customerController');
const { protect, adminOnly, requirePermission } = require('../middleware/authMiddleware');
const { upload } = require('../config/cloudinary');

// Reading customers: admin, or a worker allowed to book OR deliver
router.get('/', protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getCustomers);
// Khata lookup (admin only)
router.get('/khata/:identifier', protect, adminOnly, getCustomerKhataBalance);
// Dues endpoint (admin, or worker with delivery permission) - ONLY khata data worker can read
router.get('/:id/dues', protect, requirePermission('canDeliverOrder'), getCustomerDues);
router.get('/:id', protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getCustomerById);

// Creating customers and saving measurements: only workers allowed to book
router.post('/', protect, requirePermission('canCreateOrder'), upload.single('profileImage'), createCustomer);
router.put('/:id/measurements', protect, requirePermission('canCreateOrder'), updateMeasurements);

// Money records, full profile, editing, deleting: admin only
router.get('/:id/profile', protect, adminOnly, getCustomerProfile);
router.get('/:id/ledger', protect, adminOnly, getCustomerLedger);
router.post('/:id/settle', protect, adminOnly, settleCustomerKhata);
router.post('/:id/apply-credit', protect, adminOnly, applyCustomerCredit);
router.post('/:id/refund-credit', protect, adminOnly, refundCustomerCredit);
router.patch('/:id/legacy-balance', protect, adminOnly, updateLegacyBalance);
router.put('/:id', protect, adminOnly, upload.single('profileImage'), updateCustomer);
router.delete('/:id', protect, adminOnly, deleteCustomer);
router.delete('/:id/measurements/:category', protect, adminOnly, deleteMeasurementCategory);

module.exports = router;