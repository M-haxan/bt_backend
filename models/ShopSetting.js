const mongoose = require('mongoose');

const shopSettingSchema = new mongoose.Schema({
    shopName: {
        type: String,
        required: true,
        default: 'Balouch Tailors',
        trim: true
    },
    tagline: {
        type: String,
        default: 'Gents Shalwar Qameez Specialist',
        trim: true
    },
    proprietor: {
        type: String,
        default: 'Zubair Balouch',
        trim: true
    },
    primaryPhone: {
        type: String,
        default: '0313-4389192',
        trim: true
    },
    secondaryPhone: {
        type: String,
        default: '0306-7379919',
        trim: true
    },
    address: {
        type: String,
        default: 'Hazori Bagh Road, Street 1, Muhallah Muhammadi, Near Peer Muhammad Murad Masjid, Multan',
        trim: true
    },
    logoUrl: {
        type: String,
        default: ''
    },
    logoPublicId: {
        type: String,
        default: null
    },
    // How many suits the shop can stitch. dailySuits 0 = capacity check is off.
    capacity: {
        dailySuits: { type: Number, default: 0 },
        weeklyOff: { type: [Number], default: [] },      // 0 = Sunday ... 5 = Friday, 6 = Saturday
        readyDaysBefore: { type: Number, default: 0 },   // suits must be ready this many days before delivery
        specialDates: {                                  // Ramzan, Eid ...: wins over the two fields above
            type: [{
                _id: false,
                label: { type: String, default: '' },
                from: { type: String, required: true },  // YYYY-MM-DD
                to: { type: String, required: true },
                suitsPerDay: { type: Number, default: 0 }
            }],
            default: []
        }
    }
}, {
    timestamps: true
});

module.exports = mongoose.model('ShopSetting', shopSettingSchema);
