const express = require('express');
const {
    createOrder,
    getAllOrders,
    getOrderById,
    getCustomerOrders,
    updateOrder,
    deleteOrder,
    trackOrderPublic,
    updateOrderStatus,
    deliverOrder,
    addOrderPayment,
    getOrderPayments,
    cancelOrder,
    refundCancelledOrder
} = require('../controllers/orderController');
const { getOrdersDashboard } = require('../controllers/dashboardController');
const { trackLimiter } = require('../middleware/rateLimiters');

const { upload } = require('../config/cloudinary');
const { protect, adminOnly, requirePermission } = require('../middleware/authMiddleware');

const router = express.Router();

// Public customer tracking (order number + last 4 digits of phone)
router.get('/track/:orderNumber', trackLimiter, trackOrderPublic);

// Order status only (admin)
router.put('/:id/status', protect, adminOnly, updateOrderStatus);

// Deliver: admin, or worker with delivery permission
router.put('/:id/deliver', protect, requirePermission('canDeliverOrder'), deliverOrder);

// Cancel order: admin only
router.put('/:id/cancel', protect, adminOnly, cancelOrder);

// Refund on already cancelled order: admin only
router.post('/:id/refund', protect, adminOnly, refundCancelledOrder);

// Order payments: read and add advance payments (admin, or worker with booking or delivery permission)
router.route('/:id/payments')
    .get(protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getOrderPayments)
    .post(protect, requirePermission('canCreateOrder', 'canDeliverOrder'), addOrderPayment);

// Admin dashboard: counts and one page of upcoming deliveries
router.get('/dashboard', protect, adminOnly, getOrdersDashboard);

router.route('/')
    // Book order: admin, or worker with booking permission
    .post(protect, requirePermission('canCreateOrder'), upload.array('fabricImages', 10), createOrder)
    // View/search orders: admin, or worker who books or delivers
    .get(protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getAllOrders);

router.route('/customer/:customerId')
    .get(protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getCustomerOrders);

router.route('/:id')
    .get(protect, requirePermission('canCreateOrder', 'canDeliverOrder'), getOrderById)
    .put(protect, requirePermission('canCreateOrder'), upload.array('fabricImages', 10), updateOrder)
    .delete(protect, adminOnly, deleteOrder);

module.exports = router;