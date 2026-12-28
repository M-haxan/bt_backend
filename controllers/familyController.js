'use strict';
const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const CustomerLedger = require('../models/CustomerLedger');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const { Counter, nextSeq } = require('../models/Counter');
const asyncHandler = require('../middleware/asyncHandler');
const httpError = require('../utils/httpError');
const { customerFieldsFor } = require('../utils/customerFields');
const { toText } = require('../utils/orderPricing');
const { runInTransaction } = require('../utils/withTransaction');
const { recalculateCustomer, assertAccountSane } = require('../services/accountingService');

const FAMILY_NUMBER_BASE = 100; // first family is F-101

const loadCustomer = async (id, session = null, label = 'Customer') => {
    const doc = mongoose.isValidObjectId(id) ? await Customer.findById(id).session(session) : null;
    if (!doc) throw httpError(404, `${label} not found`);
    return doc;
};

// 3001234567 / 923001234567 / 0300-1234567 -> 03001234567
const cleanPhone = (value) => {
    const text = toText(value, 30);
    const digits = text.replace(/\D/g, '');
    if (digits.length === 10 && digits.startsWith('3')) return `0${digits}`;
    if (digits.length === 12 && digits.startsWith('923')) return `0${digits.slice(2)}`;
    return digits.length === 11 && digits.startsWith('03') ? digits : text;
};

const phoneOwner = (phone, session, exceptIds = []) =>
    Customer.findOne({
        _id: { $nin: exceptIds },
        phone: { $in: [phone, phone.replace(/^0/, '')] }
    }).session(session);

// The head gets a family number with the first member. Always saves the head, so that
// two requests for the same family cannot run past each other.
const claimHead = async (headId, session) => {
    const head = await loadCustomer(headId, session, 'Family head');
    if (head.familyHead) {
        throw httpError(400, `${head.name} is already a member of a family and cannot be a family head`);
    }
    if (!head.familyNumber) {
        head.familyNumber = FAMILY_NUMBER_BASE + (await nextSeq('familyNumber', session));
    }
    head.set('updatedAt', new Date());
    head.markModified('updatedAt');
    await head.save({ session });
    return head;
};

const audit = (req, session, action, customer, before, after) =>
    AuditLog.create([{
        action,
        entityType: 'Customer',
        entityId: customer._id,
        customer: customer._id,
        before,
        after,
        reason: action,
        by: { userType: req.user.role || 'admin', id: req.user._id, name: req.user.name || 'Admin' }
    }], { session });

const familyResponse = async (req, customerId) => {
    const customer = await loadCustomer(customerId);
    const fields = customerFieldsFor(req.user);
    const headId = customer.familyHead || customer._id;
    const [head, members] = await Promise.all([
        Customer.findById(headId).select(fields),
        Customer.find({ familyHead: headId }).select(fields).sort({ createdAt: 1 })
    ]);
    return { familyNumber: head.familyNumber, head, members };
};

// GET /customer/:id/family (id may be the head or any member)
const getFamily = asyncHandler(async (req, res) => {
    res.status(200).json(await familyResponse(req, req.params.id));
});

// POST /customer/:id/family/members : new person with only a name (measurements optional)
const addFamilyMember = asyncHandler(async (req, res) => {
    const name = toText(req.body.name, 100);
    if (!name) throw httpError(400, 'Name is required');
    const phone = cleanPhone(req.body.phone);
    const measurements = Array.isArray(req.body.measurements) ? req.body.measurements : [];

    // Continue from existing numbers the first time the counter is used
    if (!(await Counter.exists({ _id: 'customerNumber' }))) {
        const last = await Customer.findOne({ customerNumber: { $ne: null } }).sort({ customerNumber: -1 });
        await Counter.create([{ _id: 'customerNumber', seq: last?.customerNumber || 1000 }]);
    }

    const member = await runInTransaction(async (session) => {
        const head = await claimHead(req.params.id, session);

        const siblings = await Customer.find({ familyHead: head._id }).select('name').session(session).lean();
        if ([head, ...siblings].some((p) => p.name.trim().toLowerCase() === name.toLowerCase())) {
            throw httpError(400, `${name} is already in this family`);
        }

        const ownPhone = phone && phone !== cleanPhone(head.phone) ? phone : undefined;
        if (ownPhone && (await phoneOwner(ownPhone, session))) {
            throw httpError(400, 'Another customer already has this phone number. Use "Link existing customer" instead.');
        }

        const [created] = await Customer.create([{
            customerNumber: await nextSeq('customerNumber', session),
            name,
            phone: ownPhone,
            relation: toText(req.body.relation, 50),
            familyHead: head._id,
            familyNumber: head.familyNumber,
            stitchingPreferences: req.body.stitchingPreferences || {},
            measurements: measurements.filter((m) => m && m.category).map((m) => ({
                category: m.category,
                data: m.data || {},
                preferences: m.preferences || []
            }))
        }], { session });
        return created;
    });

    res.status(201).json({ member, ...(await familyResponse(req, member._id)) });
});

// POST /customer/:id/family/link : an existing customer joins. Their own old orders and khata stay theirs.
const linkFamilyMember = asyncHandler(async (req, res) => {
    const { customerId, relation } = req.body;

    await runInTransaction(async (session) => {
        const person = await loadCustomer(customerId, session);
        if (String(person._id) === String(req.params.id)) {
            throw httpError(400, 'A customer cannot be a member of their own family');
        }
        if (person.familyHead) {
            throw httpError(400, `${person.name} is already a member of family F-${person.familyNumber}`);
        }
        if (await Customer.exists({ familyHead: person._id }).session(session)) {
            throw httpError(400, `${person.name} is the head of family F-${person.familyNumber} and cannot join another`);
        }
        const head = await claimHead(req.params.id, session);
        person.familyHead = head._id;
        person.familyNumber = head.familyNumber;
        person.relation = toText(relation, 50);
        await person.save({ session });
        await audit(req, session, 'family.link', person, null, { familyHead: head._id });
    });

    res.status(200).json(await familyResponse(req, req.params.id));
});

// POST /customer/:id/family/independent : a member leaves with own phone. Old family bills stay with the head.
const makeIndependent = asyncHandler(async (req, res) => {
    const person = await runInTransaction(async (session) => {
        const member = await loadCustomer(req.params.id, session);
        if (!member.familyHead) throw httpError(400, `${member.name} is not a member of a family`);

        const phone = cleanPhone(req.body.phone) || member.phone;
        if (!phone) throw httpError(400, 'A phone number is required for an independent customer');
        if (await phoneOwner(phone, session, [member._id])) {
            throw httpError(400, 'Another customer already has this phone number');
        }

        const head = await loadCustomer(member.familyHead, session, 'Family head');
        await audit(req, session, 'family.independent', member, { familyHead: head._id }, { phone });
        member.phone = phone;
        member.address = toText(req.body.address, 300) || member.address || head.address;
        member.city = member.city || head.city;
        member.familyHead = null;
        member.familyNumber = null;
        member.relation = '';
        await member.save({ session });
        return member;
    });
    res.status(200).json(person);
});

// POST /customer/:id/family/change-head { newHeadId, moveAccount, phone, oldHeadRelation }
// moveAccount true: every order, payment and balance of the old head goes to the new head.
// moveAccount false: old orders and their balance stay with the old head; only new orders go to the new head.
const changeFamilyHead = asyncHandler(async (req, res) => {
    const { newHeadId, moveAccount } = req.body;
    if (typeof moveAccount !== 'boolean') {
        throw httpError(400, 'Choose whether the old balance moves to the new head');
    }

    await runInTransaction(async (session) => {
        const oldHead = await loadCustomer(req.params.id, session, 'Family head');
        const newHead = await loadCustomer(newHeadId, session, 'New head');
        if (String(newHead.familyHead) !== String(oldHead._id)) {
            throw httpError(400, `${newHead.name} is not a member of this family`);
        }

        const phone = cleanPhone(req.body.phone) || newHead.phone;
        if (!phone) throw httpError(400, 'The new head needs a phone number');
        if (await phoneOwner(phone, session, [oldHead._id, newHead._id])) {
            throw httpError(400, 'Another customer already has this phone number');
        }

        // Older suits without a wearer mean "the order's customer": write that down before the customer changes
        if (moveAccount) {
            if (oldHead.legacyBalance * newHead.legacyBalance < 0) {
                throw httpError(409, 'One of them has an old due and the other an old credit. Settle these first, then change the head.');
            }
            const orders = await Order.find({ customer: oldHead._id }).session(session);
            for (const order of orders) {
                [...order.suits, ...order.alterations].forEach((item) => { if (!item.wearer) item.wearer = oldHead._id; });
                order.customer = newHead._id;
                await order.save({ session });
            }
            await Payment.updateMany({ customer: oldHead._id }, { $set: { customer: newHead._id } }, { session });
            await CustomerLedger.updateMany({ customer: oldHead._id }, { $set: { customer: newHead._id } }, { session });
            newHead.legacyBalance = (newHead.legacyBalance || 0) + (oldHead.legacyBalance || 0);
            oldHead.legacyBalance = 0;
        }

        newHead.phone = phone;
        newHead.whatsapp = newHead.whatsapp || oldHead.whatsapp;
        newHead.address = newHead.address || oldHead.address;
        newHead.city = newHead.city || oldHead.city;
        newHead.familyHead = null;
        newHead.relation = '';
        oldHead.familyHead = newHead._id;
        oldHead.relation = toText(req.body.oldHeadRelation, 50);
        if (cleanPhone(oldHead.phone) === phone) oldHead.phone = undefined; // the number moved to the new head
        await newHead.save({ session });
        await oldHead.save({ session });
        await Customer.updateMany(
            { familyHead: oldHead._id, _id: { $ne: newHead._id } },
            { $set: { familyHead: newHead._id } },
            { session }
        );

        assertAccountSane(await recalculateCustomer(oldHead._id, session));
        assertAccountSane(await recalculateCustomer(newHead._id, session));
        await audit(req, session, 'family.change_head', newHead, { head: oldHead._id }, { head: newHead._id, moveAccount });
    });

    res.status(200).json(await familyResponse(req, newHeadId));
});

module.exports = { getFamily, addFamilyMember, linkFamilyMember, makeIndependent, changeFamilyHead };
