import crypto from "crypto";
import CommunityProject from "../models/CommunityProject.js";

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function getClientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.ip || req.socket?.remoteAddress || "unknown";
}

function isAuthorizedToModify(project, req) {
  if (!req.user) return false;
  if (req.user.role === "admin") return true;
  return Boolean(project.publishedBy && project.publishedBy.toString() === req.user._id.toString());
}

export const publishProject = async (req, res) => {
  try {
    const {
      name,
      description,
      board,
      runtime,
      components,
      connections,
      code,
      projectFiles,
      openCodeTabs,
      activeCodeFileId,
      thumbnail,
      tags,
      category,
      difficulty,
      author,
      exportedAt,
      forkedFrom,
      forkedFromName,
    } = req.body;

    const cleanName = String(name || "").trim().slice(0, 120);
    if (!cleanName) {
      return res.status(400).json({ message: "Project name is required" });
    }
    if (!req.user) {
      return res.status(401).json({ message: "Sign in required to publish projects" });
    }

    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t || "").trim().toLowerCase().slice(0, 32)).filter(Boolean).slice(0, 8)
      : [];

    const authorName = String(author || req.user.name || "OpenHW User").trim().slice(0, 60) || "OpenHW User";

    const project = await CommunityProject.create({
      name: cleanName,
      description: String(description || "").trim().slice(0, 2000),
      board: String(board || "arduino_uno").slice(0, 80),
      runtime: String(runtime || "arduino").slice(0, 40),
      components: Array.isArray(components) ? components : [],
      connections: Array.isArray(connections) ? connections : [],
      code: typeof code === "string" ? code : "",
      projectFiles: Array.isArray(projectFiles) ? projectFiles : [],
      openCodeTabs: Array.isArray(openCodeTabs) ? openCodeTabs : [],
      activeCodeFileId: String(activeCodeFileId || ""),
      thumbnail: typeof thumbnail === "string" ? thumbnail : "",
      tags: cleanTags,
      category: String(category || "General").trim().slice(0, 40) || "General",
      difficulty: String(difficulty || "Beginner").trim().slice(0, 24) || "Beginner",
      exportedAt: String(exportedAt || new Date().toISOString()),
      publishedBy: req.user._id,
      publishedByName: authorName,
      forkedFrom: forkedFrom || null,
      forkedFromName: String(forkedFromName || "").trim().slice(0, 120),
    });

    return res.status(201).json({
      success: true,
      project,
    });
  } catch (error) {
    return res.status(500).json({ message: "Failed to publish project", error: error.message });
  }
};

export const listCommunityProjects = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const board = String(req.query.board || "").trim();
    const category = String(req.query.category || "").trim();
    const difficulty = String(req.query.difficulty || "").trim();
    const sortKey = String(req.query.sort || "newest").trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(60, Number(req.query.limit) || 24));

    const filter = { status: { $ne: "hidden" } };
    if (board && board !== "all") {
      filter.board = new RegExp(board.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
    if (category && category !== "all") filter.category = category;
    if (difficulty && difficulty !== "all") filter.difficulty = difficulty;
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [
        { name: rx },
        { description: rx },
        { publishedByName: rx },
        { tags: rx },
      ];
    }

    const sortMap = {
      likes: { likes: -1, createdAt: -1 },
      views: { views: -1, createdAt: -1 },
      forks: { forksCount: -1, createdAt: -1 },
      newest: { createdAt: -1 },
    };
    const sort = sortMap[sortKey] || sortMap.newest;

    const [projects, total] = await Promise.all([
      CommunityProject.find(filter)
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      CommunityProject.countDocuments(filter),
    ]);

    return res.json({ success: true, projects, total, page, limit });
  } catch (error) {
    return res.status(500).json({ message: "Failed to list projects", error: error.message });
  }
};

export const getCommunityProject = async (req, res) => {
  try {
    const { id } = req.params;
    const project = await CommunityProject.findOneAndUpdate(
      { _id: id, status: { $ne: "hidden" } },
      { $inc: { views: 1 } },
      { new: true }
    ).lean();

    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }
    return res.json({ success: true, project });
  } catch (error) {
    return res.status(500).json({ message: "Failed to load project", error: error.message });
  }
};

export const updateProjectName = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: "Project name is required" });
    }
    const project = await CommunityProject.findById(id);
    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }
    if (!isAuthorizedToModify(project, req)) {
      return res.status(403).json({ message: "Not authorized" });
    }
    project.name = String(name).trim().slice(0, 120);
    if (typeof description === "string") {
      project.description = description.trim().slice(0, 2000);
    }
    await project.save();
    return res.json({ success: true, project });
  } catch (error) {
    return res.status(500).json({ message: "Failed to update project", error: error.message });
  }
};

export const unpublishProject = async (req, res) => {
  try {
    const { id } = req.params;
    const project = await CommunityProject.findById(id);
    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }
    if (!isAuthorizedToModify(project, req)) {
      return res.status(403).json({ message: "Not authorized to unpublish this project" });
    }
    await CommunityProject.findByIdAndDelete(id);
    return res.json({ success: true, message: "Project unpublished" });
  } catch (error) {
    return res.status(500).json({ message: "Failed to unpublish project", error: error.message });
  }
};

export const toggleLikeProject = async (req, res) => {
  try {
    const { id } = req.params;
    const actorKey = req.user
      ? `u:${req.user._id}`
      : `g:${String(req.body?.guestId || getClientIp(req)).slice(0, 64)}`;

    const project = await CommunityProject.findById(id);
    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }

    const idx = project.likedBy.indexOf(actorKey);
    let liked = false;
    if (idx === -1) {
      project.likedBy.push(actorKey);
      liked = true;
    } else {
      project.likedBy.splice(idx, 1);
      liked = false;
    }
    project.likes = project.likedBy.length;
    await project.save();

    return res.json({ success: true, liked, likes: project.likes });
  } catch (error) {
    return res.status(500).json({ message: "Failed to toggle like", error: error.message });
  }
};

export const forkCommunityProject = async (req, res) => {
  try {
    const { id } = req.params;
    const project = await CommunityProject.findByIdAndUpdate(
      id,
      { $inc: { forksCount: 1 } },
      { new: true }
    ).lean();
    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }
    return res.json({ success: true, project });
  } catch (error) {
    return res.status(500).json({ message: "Failed to fork project", error: error.message });
  }
};

export const reportCommunityProject = async (req, res) => {
  try {
    const { id } = req.params;
    const actorKey = req.user ? `u:${req.user._id}` : `ip:${hashToken(getClientIp(req)).slice(0, 16)}`;
    const project = await CommunityProject.findById(id);
    if (!project) {
      return res.status(404).json({ message: "Project not found" });
    }
    if (!project.reportedBy.includes(actorKey)) {
      project.reportedBy.push(actorKey);
      project.reportCount = project.reportedBy.length;
      if (project.reportCount >= 5) {
        project.status = "hidden";
      }
      await project.save();
    }
    return res.json({ success: true, reportCount: project.reportCount });
  } catch (error) {
    return res.status(500).json({ message: "Failed to report project", error: error.message });
  }
};
