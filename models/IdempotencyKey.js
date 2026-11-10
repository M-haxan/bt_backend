'use strict';
const mongoose = require('mongoose');

const idempotencyKeySchema = new mongoose.Schema({
    key: {
        type: String,
        required: true,
        unique: true
    },
    scope: {
        type: String,
        default: 'default'
    },
    status: {
        type: Number,
        default: 200
    },
    response: {
        type: mongoose.Schema.Types.Mixed
    },
    createdAt: {
        type: Date,
        default: Date.now,
        expires: 172800 // 48 hours in seconds
    }
});

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);

