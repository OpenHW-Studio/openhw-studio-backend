import { Router } from "express";
import { protectRoute, optionalAuth } from "../middleware/authMiddleware.js";
import {
  publishProject,
  listCommunityProjects,
  getCommunityProject,
  updateProjectName,
  unpublishProject,
  toggleLikeProject,
  forkCommunityProject,
  reportCommunityProject,
} from "../controllers/communityController.js";

const router = Router();

router.get("/projects", listCommunityProjects);
router.get("/project/:id", getCommunityProject);
router.post("/publish", protectRoute, publishProject);
router.patch("/project/:id", protectRoute, updateProjectName);
router.delete("/project/:id", protectRoute, unpublishProject);
router.post("/project/:id/like", optionalAuth, toggleLikeProject);
router.post("/project/:id/fork", forkCommunityProject);
router.post("/project/:id/report", optionalAuth, reportCommunityProject);

export default router;
