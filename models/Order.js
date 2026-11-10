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
        }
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
    balanceAmount: { type: Number, default: 0 },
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
    // If previous customer Khata was adjusted on this order booking
    previousKhataAdjusted: {
        type: { 
            type: String, 
            enum: ['none', 'added_due', 'deducted_advance'], 
            default: 'none' 
        },
        amount: { type: Number, default: 0 }
    },
    legacyKhataAdjusted: {
        type: { type: String },
        amount: { type: Number, default: 0 }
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

module.exports = mongoose.model('Order', orderSchema);