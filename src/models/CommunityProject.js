import mongoose from "mongoose";

const communityProjectSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, default: "", trim: true },
  board: { type: String, default: "arduino_uno" },
  runtime: { type: String, default: "arduino" },
  components: { type: Array, default: [] },
  connections: { type: Array, default: [] },
  code: { type: String, default: "" },
  projectFiles: { type: Array, default: [] },
  openCodeTabs: { type: Array, default: [] },
  activeCodeFileId: { type: String, default: "" },
  thumbnail: { type: String, default: "" },
  tags: { type: [String], default: [] },
  category: { type: String, default: "General" },
  difficulty: { type: String, default: "Beginner" },
  exportedAt: { type: String, default: "" },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  publishedByName: { type: String, default: "OpenHW User" },
  views: { type: Number, default: 0 },
  likes: { type: Number, default: 0 },
  likedBy: { type: [String], default: [] },
  forksCount: { type: Number, default: 0 },
  forkedFrom: { type: mongoose.Schema.Types.ObjectId, ref: "CommunityProject", default: null },
  forkedFromName: { type: String, default: "" },
  status: { type: String, enum: ["published", "hidden"], default: "published" },
  reportCount: { type: Number, default: 0 },
  reportedBy: { type: [String], default: [] },
}, { timestamps: true });

communityProjectSchema.index({ createdAt: -1 });
communityProjectSchema.index({ likes: -1, createdAt: -1 });
communityProjectSchema.index({ board: 1, category: 1 });

export default mongoose.model("CommunityProject", communityProjectSchema);
