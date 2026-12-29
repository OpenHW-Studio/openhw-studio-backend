import mongoose from "mongoose";

const liveEditRequestSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    userName: { type: String, required: true },
    requestedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const liveParticipantSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    userName: { type: String, required: true },
  },
  { _id: false },
);

const liveChatMessageSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    userId: { type: String, required: true },
    userName: { type: String, required: true },
    role: { type: String, enum: ["teacher", "student", "viewer"], default: "student" },
    text: { type: String, required: true, maxlength: 500 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const liveSimulationSessionSchema = new mongoose.Schema(
  {
    sessionCode: { type: String, required: true, unique: true, index: true },
    classId: { type: String, required: true, index: true },
    className: { type: String, trim: true, default: "Live Class" },
    teacherId: { type: String, required: true, index: true },
    teacherName: { type: String, trim: true, default: "Teacher" },
    status: { type: String, enum: ["active", "ended"], default: "active", index: true },
    endedAt: { type: Date, default: null },
    studentIds: { type: [String], default: [] },
    studentRoster: { type: [liveParticipantSchema], default: [] },
    editorStudentIds: { type: [String], default: [] },
    pendingEditRequests: { type: [liveEditRequestSchema], default: [] },
    chatMessages: { type: [liveChatMessageSchema], default: [] },
    snapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    simulationState: {
      isRunning: { type: Boolean, default: false },
      isPaused: { type: Boolean, default: false },
      action: { type: String, default: "stop" },
      simState: { type: String, default: "stopped" },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: String, default: "" },
      updatedByRole: { type: String, default: "" },
    },
    ip: { type: String },
    lat: { type: Number },
    lng: { type: Number },
  },
  { timestamps: true },
);

export default mongoose.model("LiveSimulationSession", liveSimulationSessionSchema);
