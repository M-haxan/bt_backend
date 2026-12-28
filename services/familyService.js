'use strict';
const Customer = require('../models/Customer');

// What a member borrows from the head
const HEAD_CONTACT_FIELDS = 'name phone whatsapp address city customerNumber familyNumber';

// Ids of everyone in this customer's family (just the customer when there is no family)
const getFamilyIds = async (customer) => {
    const headId = customer.familyHead || customer._id;
    const members = await Customer.find({ familyHead: headId }).select('_id').lean();
    return new Set([headId, customer._id, ...members.map((m) => m._id)].map(String));
};

module.exports = { HEAD_CONTACT_FIELDS, getFamilyIds };
