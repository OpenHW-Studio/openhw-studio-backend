import { Router } from "express";
import { protectRoute } from "../middleware/authMiddleware.js";
import {
  createClassroom,
  joinClassroomByCode,
  inviteStudents,
  getMyClassrooms,
  getClassroomById,
  getClassroomStudents,
  removeClassroomStudent,
  updateClassroom,
  updateClassroomCampus,
  createAssignment,
  updateAssignment,
  getAssignmentSubmissions,
  getMyAssignmentSubmission,
  upsertAssignmentSubmission,
  gradeSubmission,
  getAssignments,
  createNotice,
  updateNotice,
  getClassroomNotices,
  deleteClassroom,
  deleteAssignment,
  deleteNotice,
  uploadClassroomAssets,
  createComment,
  getComments,
  deleteComment,
  assignAdventureMapToClassroom,
  unassignAdventureMapFromClassroom,
} from "../controllers/classroomController.js";
import {
  getClassAdventureConfig,
  upsertClassAdventureConfig,
  getResolvedClassAdventure,
  getMyClassAdventureProgress,
  postClassAdventureProgressEvent,
  getClassAdventureStudentProgress,
  unlockAdventureComponents,
  getAdventureUnlocks,
} from "../controllers/classAdventureController.js";
import { classroomUpload } from "../middleware/classroomUpload.js";

const router = Router();

router.post("/", protectRoute, createClassroom);
router.post("/join", protectRoute, joinClassroomByCode);
router.post("/:classId/invite", protectRoute, inviteStudents);
router.post("/uploads", protectRoute, classroomUpload.array("files", 10), uploadClassroomAssets);
router.get("/", protectRoute, getMyClassrooms);
router.get("/:classId/students", protectRoute, getClassroomStudents);
router.delete("/:classId/students/:studentId", protectRoute, removeClassroomStudent);

router.post("/:classId/assignments", protectRoute, createAssignment);
router.put("/:classId/assignments/:assignmentId", protectRoute, updateAssignment);
router.get("/assignments", protectRoute, getAssignments);
router.get("/:classId/assignments/:assignmentId/submissions", protectRoute, getAssignmentSubmissions);
router.get("/:classId/assignments/:assignmentId/submission", protectRoute, getMyAssignmentSubmission);
router.post("/:classId/assignments/:assignmentId/submission", protectRoute, upsertAssignmentSubmission);
router.post("/:classId/assignments/:assignmentId/submission/grade", protectRoute, gradeSubmission);
router.delete("/:classId/assignments/:assignmentId", protectRoute, deleteAssignment);

router.post("/:classId/notices", protectRoute, createNotice);
router.put("/:classId/notices/:noticeId", protectRoute, updateNotice);
router.get("/:classId/notices", protectRoute, getClassroomNotices);
router.delete("/:classId/notices/:noticeId", protectRoute, deleteNotice);

router.post("/:classId/comments", protectRoute, createComment);
router.get("/:classId/comments", protectRoute, getComments);
router.delete("/:classId/comments/:commentId", protectRoute, deleteComment);

router.get("/:classId/adventure/config", protectRoute, getClassAdventureConfig);
router.put("/:classId/adventure/config", protectRoute, upsertClassAdventureConfig);
router.get("/:classId/adventure", protectRoute, getResolvedClassAdventure);
router.get("/:classId/adventure/progress/me", protectRoute, getMyClassAdventureProgress);
router.post("/:classId/adventure/progress/events", protectRoute, postClassAdventureProgressEvent);
router.get("/:classId/adventure/progress/students", protectRoute, getClassAdventureStudentProgress);
router.get("/:classId/adventure/unlocks", protectRoute, getAdventureUnlocks);
router.post("/:classId/adventure/unlocks", protectRoute, unlockAdventureComponents);

router.post("/:classId/adventure-maps/assign", protectRoute, assignAdventureMapToClassroom);
router.post("/:classId/adventure-maps/unassign", protectRoute, unassignAdventureMapFromClassroom);

router.get("/:classId", protectRoute, getClassroomById);
router.put("/:classId", protectRoute, updateClassroom);
router.patch("/:classId/campus", protectRoute, updateClassroomCampus);
router.delete("/:classId", protectRoute, deleteClassroom);

export default router;
