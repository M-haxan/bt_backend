//import mongoose
const mongoose = require('mongoose');
//creating schema
const orderSchema = new mongoose.Schema({
    orderNumber: { type: Number, unique: true }, 
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    // creating suits array to store multiple suits in one order
    suits: [{
        suitNumber: { type: String }, // e.g. BT-1001-1, BT-1001-2
        serviceType: { type: String, default: 'Shalwar Qameez' }, // Garment category defined in Settings
        basePrice: { type: Number, default: 0 }, // Base stitching rate
        customizations: [{ // Add-ons selected by user with prices
            name: { type: String },
            urduName: { type: String },
            price: { type: Number, default: 0 }
        }],
        fabricDetails: { type: String, required: true },
        volumeNo:{ type: String, required: true },
        staticTags:[],
        customDesign: {type: String},
        designImage: {type: String},
        fabricImage: {
            url: { type: String },
            publicId: { type: String }
        },
        price: {type: Number, required: true},
        wearer: { 
            type: mongoose.Schema.Types.ObjectId, 
            ref: 'Customer' 
        },
        deliveredAt: { type: Date, default: null }, // set when THIS suit is handed over

        // Stage 1: Cutting
        cutting: {
            isSelf: { type: Boolean, default: true },
            assignedWorker: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
            status: { type: String, enum: ['Pending', 'In Progress', 'Completed'], default: 'Pending' },
            wage: { type: Number, default: 0 }
        },
        // Stage 2: Stitching (with QC approval)
        stitching: {
            isSelf: { type: Boolean, default: false },
            assignedWorker: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
            status: { 
                type: String, 
                enum: ['Pending', 'Assigned', 'Submitted for Inspection', 'Approved', 'Rework Required'], 
                default: 'Pending' 
            },
            reworkNotes: { type: String, default: '' },
            wage: { type: Number, default: 0 },
            approvedAt: { type: Date, default: null }
        },
        // Stage 3: Finishing / Pressing
        finishing: {
            isSelf: { type: Boolean, default: true },
            assignedWorker: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
            status: { type: String, enum: ['Pending', 'In Progress', 'Completed'], default: 'Pending' },
            wage: { type: Number, default: 0 }
        },
        // Backward compatibility fields
        assignedWorker: { 
            type: mongoose.Schema.Types.ObjectId, 
            ref: 'Worker' 
        },
        stitchingStatus: { 
            type: String, 
            enum: ['Pending', 'Assigned', 'Submitted for Inspection', 'Stitched', 'Rework Required'], 
            default: 'Pending' 
        }
    }],
    alterations:[{
        description: { type: String },
        price: { type: Number },
        wearer: { 
            type: mongoose.Schema.Types.ObjectId, 
            ref: 'Customer' 
        },
        deliveredAt: { type: Date, default: null }
    }],
    // One entry per hand-over. Amounts are frozen here (discount already shared out),
    // and add up to netAmount once the order is fully delivered.
    deliveries: [{
        date: { type: Date, required: true },
        amount: { type: Number, required: true },
        items: [{
            itemType: { type: String, enum: ['suit', 'alteration'] },
            itemId: { type: mongoose.Schema.Types.ObjectId },
            suitNumber: { type: String, default: '' },
            label: { type: String, default: '' },
            wearer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
            wearerName: { type: String, default: '' },
            amount: { type: Number, default: 0 }
        }],
        by: { type: String, default: '' },
        // The money side of the printed delivery slip, frozen so that the same slip can be printed again
        slip: {
            type: new mongoose.Schema({
                totalBill: Number,
                paidBefore: Number,
                creditUsed: Number,
                received: Number, // cash of that day: for this order and for older dues
                duesReceived: Number,
                creditCreated: Number,
                paymentMethod: String,
                balance: Number, // still payable for what was delivered
                remainingItems: Number,
                advanceHeld: Number,
                previousDues: [{ _id: false, orderNumber: Number, amount: Number }], // no orderNumber: old opening due
                previousDuesLeft: Number
            }, { _id: false }),
            default: undefined
        }
    }],
    // Suits / alterations dropped after a part of the order was already handed over
    cancelledItems: [{
        itemType: { type: String },
        suitNumber: { type: String, default: '' },
        label: { type: String, default: '' },
        wearerName: { type: String, default: '' },
        price: { type: Number, default: 0 }
    }],
    // Itemized services & add-on choices selected for this order
    orderItems: [{
        name: { type: String },
        category: { type: String },
        rate: { type: Number, default: 0 },
        quantity: { type: Number, default: 1 },
        total: { type: Number, default: 0 }
    }],

    subtotal: { type: Number, default: 0 },
    discountPercent: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    netAmount: { type: Number },
    totalAmount: { type: Number },
    advancePaid: { type: Number, default: 0 },
    paidAmount: { type: Number, default: 0 },
    balanceAmount: { type: Number, default: 0 }, // whole bill - paid
    dueAmount: { type: Number, default: 0 }, // handed-over value - paid (this is what the khata counts)
    bookingDate: { type: Date, default: Date.now },
    deliveryDate: { type: Date },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: {
        userType: { type: String, enum: ['admin', 'worker'] },
        workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
        name: { type: String }
    },
    cancelReason: { type: String, default: '' },
    migratedPhase1: { type: Boolean, default: false },
    orderStatus: { 
        type: String, 
        enum: ['Pending', 'In Progress', 'Completed', 'Delivered', 'Cancelled'], 
        default: 'Pending' 
    },
    // Payment received when delivering / handing over the suit
    receivedAtDelivery: {
        amount: { type: Number, default: 0 },
        date: { type: Date, default: null },
        paymentMethod: { type: String, default: 'Cash' }
    },
    createdBy: {
        userType: { type: String, enum: ['admin', 'worker'], default: 'admin' },
        workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
        name: { type: String, default: 'Admin' }
    },
    deliveredBy: {
        userType: { type: String, enum: ['admin', 'worker'], default: 'admin' },
        workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', default: null },
        name: { type: String, default: 'Admin' }
    }
}, { timestamps: true });

// Without these, MongoDB reads every order for every list and count
orderSchema.index({ bookingDate: -1, createdAt: -1 });
orderSchema.index({ orderStatus: 1, deliveryDate: 1 });
orderSchema.index({ customer: 1, bookingDate: -1 });
orderSchema.index({ 'suits.stitchingStatus': 1 });
orderSchema.index({ 'suits.wearer': 1 });
orderSchema.index({ 'suits.assignedWorker': 1 });
orderSchema.index({ 'suits.stitching.assignedWorker': 1 });

module.exports = mongoose.model('Order', orderSchema);