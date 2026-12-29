import mongoose from "mongoose";

const classSchema = new mongoose.Schema({
  name: { type: String, required: true },
  bio: { type: String, trim: true, maxlength: 500 },
  image: { type: String, trim: true },
  teacher: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  joinCode: { type: String, required: true, unique: true },
  students: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  assignments: [{ type: mongoose.Schema.Types.ObjectId, ref: "Assignment" }],
  notices: [{ type: mongoose.Schema.Types.ObjectId, ref: "Notice" }],
  assignedAdventureMaps: [{ type: mongoose.Schema.Types.ObjectId, ref: "AdventureMap" }],
  // ── Institute & Archive fields ──────────────────────────────────────────
  instituteId: { type: mongoose.Schema.Types.ObjectId, ref: "Institute", default: null, index: true },
  archived: { type: Boolean, default: false },
  // ── Hybrid Cloud-Auth + School LAN Campus Server fields ────────────────
  lanServerUrl: { type: String, trim: true, default: "" },
  campusBoxId: { type: String, trim: true, default: "" },
  campusJoinCode: { type: String, trim: true, default: "", index: true, sparse: true },
  campusLastSeenAt: { type: Date, default: null },
}, { timestamps: true });

classSchema.index({ instituteId: 1, archived: 1 });

export default mongoose.model("Class", classSchema);
