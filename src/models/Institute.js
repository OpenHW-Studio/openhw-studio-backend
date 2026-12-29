import mongoose from 'mongoose';

const instituteSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  code: { type: String, required: true, unique: true, trim: true, uppercase: true },
  domain: { type: String, trim: true, lowercase: true, default: '' },
  lanServerUrl: { type: String, trim: true, default: '' },
  campusBoxId: { type: String, trim: true, default: '' },
  campusJoinCode: { type: String, trim: true, default: '', index: true, sparse: true },
  campusSyncToken: { type: String, trim: true, default: '' },
  campusSyncTokenRotatedAt: { type: Date, default: null },
  campusSyncTokenExpiresAt: { type: Date, default: null },
  campusLastSeenAt: { type: Date, default: null },
  seatLimit: {
    teachers: { type: Number, default: 50, min: 1 },
    students: { type: Number, default: 500, min: 1 },
  },
  status: {
    type: String,
    enum: ['active', 'suspended'],
    default: 'active',
    index: true,
  },
  policies: {
    requireCampusLan: { type: Boolean, default: false },
    allowPublicSharing: { type: Boolean, default: true },
    requireEmailOtp: { type: Boolean, default: true },
  },
  admins: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
}, { timestamps: true });

export default mongoose.model('Institute', instituteSchema);
