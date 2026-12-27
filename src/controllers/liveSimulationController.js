import mongoose from "mongoose";
import {
  assertLiveSessionAccess,
  createLiveSimulationSession,
  endLiveSimulationSession,
  getActiveLiveSimulationByClassId,
  serializeLiveSimulationSession,
} from "../services/liveSimulationService.js";

const normalizeSnapshotPayload = (body = {}) => ({
  name: body.name,
  board: body.board,
  components: body.components,
  connections: body.connections,
  code: body.code,
  projectFiles: body.projectFiles,
  openCodeTabs: body.openCodeTabs,
  activeCodeFileId: body.activeCodeFileId,
});

export async function createLiveSimulation(req, res) {
  try {
    if (req.user?.role !== "teacher" && req.user?.role !== "admin") {
      return res.status(403).json({ message: "Only teachers or admins can start a live simulation." });
    }

    const { classId } = req.body || {};
    if (!mongoose.isValidObjectId(classId)) {
      return res.status(400).json({ message: "A valid classId is required." });
    }

    const session = await createLiveSimulationSession({
      classId,
      teacher: req.user,
      snapshot: normalizeSnapshotPayload(req.body),
    });

    return res.status(session?.alreadyActive ? 200 : 201).json({
      message: session?.alreadyActive
        ? "An active live meeting is already running for this class."
        : "Live simulation started successfully.",
      alreadyActive: Boolean(session?.alreadyActive),
      session: await serializeLiveSimulationSession(session.sessionCode),
    });
  } catch (error) {
    console.error("[createLiveSimulation]", error);
    return res.status(error?.status || 500).json({
      message: error?.message || "Failed to start live simulation.",
    });
  }
}

export async function getLiveSimulation(req, res) {
  try {
    const { sessionCode } = req.params;
    await assertLiveSessionAccess(sessionCode, req.user);
    const session = await serializeLiveSimulationSession(sessionCode);

    if (!session) {
      return res.status(404).json({ message: "Live simulation session not found." });
    }

    return res.json({ session });
  } catch (error) {
    console.error("[getLiveSimulation]", error);
    return res.status(error?.status || 500).json({
      message: error?.message || "Failed to load live simulation.",
    });
  }
}

export async function getActiveClassLiveSimulation(req, res) {
  try {
    const { classId } = req.params;
    if (!mongoose.isValidObjectId(classId)) {
      return res.status(400).json({ message: "A valid classId is required." });
    }

    const session = await getActiveLiveSimulationByClassId(classId, req.user);
    return res.json({ session: session || null });
  } catch (error) {
    console.error("[getActiveClassLiveSimulation]", error);
    return res.status(error?.status || 500).json({
      message: error?.message || "Failed to check active live meeting.",
    });
  }
}

export async function endLiveSimulation(req, res) {
  try {
    if (req.user?.role !== "teacher" && req.user?.role !== "admin") {
      return res.status(403).json({ message: "Only teachers or admins can end a live meeting." });
    }

    const { sessionCode } = req.params;
    const result = await endLiveSimulationSession(sessionCode, req.user);
    return res.json({
      message: "Live meeting ended successfully.",
      ...result,
    });
  } catch (error) {
    console.error("[endLiveSimulation]", error);
    return res.status(error?.status || 500).json({
      message: error?.message || "Failed to end live meeting.",
    });
  }
}
