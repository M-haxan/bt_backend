const express = require('express');
const { getSettings, updateSettings, getCalendar, checkDate, getDayOrders } = require('../controllers/capacityController');
const { protect, adminOnly, requirePermission } = require('../middleware/authMiddleware');

const router = express.Router();
router.use(protect);

router.route('/settings').get(adminOnly, getSettings).put(adminOnly, updateSettings);
// Admin, or a worker who books orders
router.get('/calendar', requirePermission('canCreateOrder'), getCalendar);
router.get('/check', requirePermission('canCreateOrder'), checkDate);
router.get('/day', requirePermission('canCreateOrder'), getDayOrders);

module.exports = router;
