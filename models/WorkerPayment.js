const mongoose = require('mongoose');

const workerPaymentSchema = new mongoose.Schema({
    worker: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Worker',
        required: true
    },
    startDate: {
        type: Date,
        required: true
    },
    endDate: {
        type: Date,
        required: true
    },
    paymentDate: {
        type: Date,
        default: Date.now
    },
    totalEarned: {
        type: Number,
        required: true
    },
    totalAdvance: {
        type: Number,
        required: true
    },
    netPaid: {
        type: Number,
        required: true
    },
    notes: {
        type: String,
        default: ''
    }
}, { timestamps: true });

// Without these, MongoDB reads the whole collection for every list and count
workerPaymentSchema.index({ worker: 1, paymentDate: -1 });

module.exports = mongoose.model('WorkerPayment', workerPaymentSchema);
