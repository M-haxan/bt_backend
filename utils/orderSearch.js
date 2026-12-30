const escapeRegex = require('./escapeRegex');

// "5", "#5", "BT-5", "bt 5" -> order 5. "BT-5-2" -> also order 5 (its suit 2).
// Returns null for text that is not an order number, such as a name or a phone number.
const parseOrderNumber = (text) => {
    const match = String(text).trim().match(/^(#?\s*bt\s*[-\s#]?\s*|#\s*)?(\d+)(?:[-\s]+(\d+))?$/i);
    if (!match) return null;
    const [, prefix, number, suit] = match;
    // Without BT or # a leading zero or a long number is a phone: 0300, 3001234567, 0300-1234567
    if (!prefix && (number.startsWith('0') || (number + (suit || '')).length > 6)) return null;
    const orderNumber = Number(number);
    if (!Number.isSafeInteger(orderNumber)) return null;
    return { orderNumber, suit: suit ? Number(suit) : null, isExact: Boolean(prefix || suit) };
};

// The digits may be stored with spaces or dashes: 0300-1234567
const spaced = (digits) => digits.split('').join('[\\s\\-.]*');

// Phone numbers are stored as 0300..., +92300... or 300...; all three find the same person.
const phoneRegex = (text) => {
    const value = String(text).trim();
    if (!/^[+\d\s\-().]+$/.test(value)) return null;
    const digits = value.replace(/\D/g, '');
    const local = digits.replace(/^(?:0092|0)/, '');
    const hasCountryCode = /^(?:\+|0092)/.test(value) || digits.length >= 11;
    const number = hasCountryCode ? local.replace(/^92/, '') : local;
    if (!number) return null;
    if (hasCountryCode || digits.startsWith('0')) {
        return new RegExp(`^\\s*(?:(?:\\+|00)?92|0)?[\\s\\-.]*${spaced(number)}`);
    }
    // A few digits from anywhere in the number, such as its last four
    return number.length >= 4 ? new RegExp(spaced(number)) : null;
};

// Every typed word must be in the name; order and extra spaces do not matter.
const wordRegexes = (text, startOfWord) => String(text).trim().split(/\s+/)
    .map((word) => new RegExp(`${startOfWord ? '(?:^|[\\s(.\\-])' : ''}${escapeRegex(word)}`, 'i'));

// People whose name has a word starting with the text. Only if there are none, the text may be inside a word.
const findPeopleByName = async (Customer, text) => {
    for (const startOfWord of [true, false]) {
        const people = await Customer.find({ $and: wordRegexes(text, startOfWord).map((name) => ({ name })) }).select('_id').lean();
        if (people.length > 0) return people;
    }
    return [];
};

const ordersOf = (people) => {
    const ids = people.map((person) => person._id);
    return [{ customer: { $in: ids } }, { 'suits.wearer': { $in: ids } }, { 'alterations.wearer': { $in: ids } }];
};

// Database condition for the orders search box: order number, phone, name, and last the cloth and design text.
const buildOrderSearch = async (Customer, text) => {
    const search = String(text).trim();
    const order = parseOrderNumber(search);
    if (order?.isExact) return { orderNumber: order.orderNumber };

    const phone = phoneRegex(search);
    if (order || phone) {
        const people = phone ? await Customer.find({ $or: [{ phone }, { whatsapp: phone }] }).select('_id').lean() : [];
        return { $or: [...(order ? [{ orderNumber: order.orderNumber }] : []), ...ordersOf(people)] };
    }

    const people = await findPeopleByName(Customer, search);
    if (people.length > 0) return { $or: ordersOf(people) };

    const regex = new RegExp(escapeRegex(search), 'i');
    return { $or: ['fabricDetails', 'volumeNo', 'customDesign', 'staticTags'].map((field) => ({ [`suits.${field}`]: regex })) };
};

module.exports = { parseOrderNumber, wordRegexes, buildOrderSearch };
