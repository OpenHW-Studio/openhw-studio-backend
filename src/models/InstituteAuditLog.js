import mongoose from 'mongoose';

const instituteAuditLogSchema = new mongoose.Schema({
  instituteId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Institute',
    required: true,
    index: true,
  },
  actorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  actorRole: {
    type: String,
    trim: true,
    default: 'institute_admin',
  },
  action: {
    type: String,
    required: true,
    trim: true,
  },
  targetType: {
    type: String,
    trim: true,
    default: '',
  },
  targetId: {
    type: String,
    trim: true,
    default: '',
  },
  summary: {
    type: String,
    trim: true,
    default: '',
  },
}, { timestamps: true });

instituteAuditLogSchema.index({ instituteId: 1, createdAt: -1 });

export default mongoose.model('InstituteAuditLog', instituteAuditLogSchema);
