'use strict';
const express = require('express');
const router = express.Router();
const { voidPayment } = require('../controllers/paymentController');
const { protect, adminOnly } = require('../middleware/authMiddleware');

router.post('/:id/void', protect, adminOnly, voidPayment);

module.exports = router;

