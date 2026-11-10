'use strict';
const mongoose = require('mongoose');

// Runs `work(session)` in a transaction. Set MONGO_TRANSACTIONS=off ONLY for local standalone MongoDB.
const runInTransaction = async (work) => {
    if (process.env.MONGO_TRANSACTIONS === 'off') return work(null);
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await work(session);
        });
        return result;
    } finally {
        await session.endSession();
    }
};

module.exports = { runInTransaction };

