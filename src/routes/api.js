import express from 'express';
const router = express.Router();
import { searchLibrary, installLibrary, listLibraries, uninstallLibrary, getLibrariesInfo, getLibrariesConfig, updateLibrariesConfig, getCachedLibraries, clearCache, getLibraryZip, getLibraryIndex } from '../controllers/libController.js';
import { protectRoute } from '../middleware/authMiddleware.js';
import userRoutes from './user.js';
import compileRoutes from './compile.js';
import { proxyCompileToWorker, isMainRole } from '../compiler/index.js';
import classroomRoutes from './classroom.js';
import progressRouter from './progress.js'
import gamificationRouter from './gamification.js'
import projectBankRouter from './projectBank.js'
import communityRouter from './community.js'
import projectRouter from './project.js'
import bugReportRouter from './bugReportRoutes.js'
import certificateRouter from './certificateRoutes.js';
import firmwareRoutes from './firmwareRoutes.js';
import campusRoutes from './campus.js';
import instituteRoutes from './institute.js';
import {
  addAdminInstituteManager,
  addAdminInstituteStudent,
  addAdminInstituteTeacher,
  createInstitute,
  getAdminInstituteGraph,
  listAdminInstitutes,
  patchAdminInstituteNode,
} from '../controllers/instituteController.js';

import { requireAdmin } from '../middleware/authorization.js';
import { requireDbReady } from '../middleware/requireDbReady.js';
import { createSharedSimulation, getSharedSimulation } from '../controllers/sharedSimulationController.js';
import {
  createLiveSimulation,
  endLiveSimulation,
  getActiveClassLiveSimulation,
  getLiveSimulation,
} from '../controllers/liveSimulationController.js';
import {
  getUsers,
  getUserById,
  updateUserRole,
  suspendUser,
  unsuspendUser,
  blockUser,
  unblockUser,
  getBlockedEmails,
  deleteUserPermanently,
} from '../controllers/adminUserController.js';

// Library Management
router.get('/admin/lib-config', protectRoute, requireAdmin, getLibrariesConfig);
router.post('/admin/lib-config/upload', protectRoute, requireAdmin, updateLibrariesConfig);
router.get('/admin/lib-cache', protectRoute, requireAdmin, getCachedLibraries);
router.delete('/admin/lib-cache', protectRoute, requireAdmin, clearCache);

router.get('/lib-search', searchLibrary);
router.get('/lib-info', getLibrariesInfo);
router.get('/lib-zip', getLibraryZip);
router.get('/lib-index', getLibraryIndex);
router.post('/lib-install', protectRoute, requireAdmin, installLibrary);
router.post('/lib-uninstall', protectRoute, requireAdmin, uninstallLibrary);
router.get('/lib-list', listLibraries);

import { approveComponent, getPendingComponents, submitComponent, rejectComponent, getInstalledComponents, deleteInstalledComponent, backupInstalledComponents, getComponentsVersion } from '../controllers/componentController.js';
router.post('/components/submit', protectRoute, submitComponent);
router.get('/admin/components/pending', protectRoute, requireAdmin, getPendingComponents);
router.post('/admin/components/approve', protectRoute, requireAdmin, approveComponent);
router.delete('/admin/components/reject/:submissionId', protectRoute, requireAdmin, rejectComponent);
router.get('/admin/components/installed', protectRoute, requireAdmin, getInstalledComponents);
router.delete('/admin/components/installed/:id', protectRoute, requireAdmin, deleteInstalledComponent);
router.get('/admin/components/backup', protectRoute, requireAdmin, backupInstalledComponents);

// Public routes for the frontend to check/fetch custom components at runtime
router.get('/components/version', getComponentsVersion);        // tiny hash — no auth needed
router.get('/components/public-installed', backupInstalledComponents);


import { getPendingDeployments, approveDeployment, rejectDeployment, rollbackDeployment, notifyChange, getNotifications, triggerBuild, getWorkflowLogs, dismissNotification } from '../controllers/deploymentController.js';
import { getInfrastructureStatus, getSystemLogs, streamSystemLogs, restartService, getUsageAnalytics, getPublicAnalytics, getAuditHistory, getPublicSystemStatus, toggleMaintenanceMode, getMaintenanceStatus, getResourceStatus, recalibrate, getCalibrationScripts, updateCalibrationScripts, getHostStatus } from '../controllers/adminController.js';
import { handleVisitorPingExpress } from '../services/telemetryService.js';

// Public Telemetry
router.post('/public/ping', handleVisitorPingExpress);
// Sanitized aggregate analytics for the public /analytics page (no auth, no IPs/coords/sessions)
router.get('/public/analytics', getPublicAnalytics);
import {
  getAdminGlobalAdventureConfig,
  upsertAdminGlobalAdventureConfig,
  getGlobalAdventureConfig,
} from '../controllers/globalAdventureController.js';

router.get('/admin/deployments/pending', protectRoute, requireAdmin, getPendingDeployments);
router.post('/admin/deployments/approve', protectRoute, requireAdmin, approveDeployment);
router.post('/admin/deployments/reject', protectRoute, requireAdmin, rejectDeployment);
router.post('/admin/deployments/rollback', protectRoute, requireAdmin, rollbackDeployment);
router.get('/admin/deployments/logs', protectRoute, requireAdmin, getWorkflowLogs);

// Infrastructure & Logs
router.get('/admin/infrastructure/status', protectRoute, requireAdmin, getInfrastructureStatus);
router.post('/admin/infrastructure/restart', protectRoute, requireAdmin, restartService);
router.get('/admin/system-logs', protectRoute, requireAdmin, getSystemLogs);
router.get('/admin/system-logs/stream', protectRoute, requireAdmin, streamSystemLogs);
router.get('/admin/usage-analytics', protectRoute, requireAdmin, getUsageAnalytics);
router.get('/admin/audit-history', protectRoute, requireAdmin, getAuditHistory);
router.post('/admin/maintenance/toggle', protectRoute, requireAdmin, toggleMaintenanceMode);
router.get('/admin/resource-status', protectRoute, requireAdmin, getResourceStatus);
router.get('/admin/host-status', protectRoute, requireAdmin, getHostStatus);
router.post('/admin/recalibrate', protectRoute, requireAdmin, recalibrate);
router.get('/admin/recalibrate/scripts', protectRoute, requireAdmin, getCalibrationScripts);
router.put('/admin/recalibrate/scripts', protectRoute, requireAdmin, updateCalibrationScripts);router.get('/admin/adventure/config', protectRoute, requireAdmin, getAdminGlobalAdventureConfig);
router.put('/admin/adventure/config', protectRoute, requireAdmin, upsertAdminGlobalAdventureConfig);
router.get('/adventure/config', protectRoute, getGlobalAdventureConfig);

// Sub-repo webhooks and notifications
router.post('/deploy/notify', notifyChange); // Webhook endpoint (no auth required for GitHub Actions)
router.get('/admin/deployments/notifications', protectRoute, requireAdmin, getNotifications);
router.delete('/admin/deployments/notifications/:id', protectRoute, requireAdmin, dismissNotification);
router.post('/admin/deployments/trigger', protectRoute, requireAdmin, triggerBuild);

// User Management & Email Blocklist
router.get('/admin/users', protectRoute, requireAdmin, getUsers);
router.get('/admin/users/:id', protectRoute, requireAdmin, getUserById);
router.patch('/admin/users/:id/role', protectRoute, requireAdmin, updateUserRole);
router.patch('/admin/users/:id/suspend', protectRoute, requireAdmin, suspendUser);
router.patch('/admin/users/:id/unsuspend', protectRoute, requireAdmin, unsuspendUser);
router.post('/admin/users/:id/block', protectRoute, requireAdmin, blockUser);
router.post('/admin/users/unblock', protectRoute, requireAdmin, unblockUser);
router.get('/admin/blocked-emails', protectRoute, requireAdmin, getBlockedEmails);
router.delete('/admin/users/:id', protectRoute, requireAdmin, deleteUserPermanently);

router.post('/simulations/share', protectRoute, createSharedSimulation);
router.get('/simulations/share/:shareId', getSharedSimulation);
router.post('/live-simulations', protectRoute, createLiveSimulation);
router.get('/live-simulations/class/:classId/active', protectRoute, getActiveClassLiveSimulation);
router.post('/live-simulations/:sessionCode/end', protectRoute, endLiveSimulation);
router.get('/live-simulations/:sessionCode', protectRoute, getLiveSimulation);

import { runAutofixController } from '../controllers/autofixController.js';
import { validateCircuitController } from '../controllers/validationController.js';

router.post('/autofix', protectRoute, runAutofixController);
router.post('/validation/run', validateCircuitController);

// User routes for authentication and management
router.use('/user', userRoutes);
// ROLE=main proxies compile-execution traffic to the compiler-worker;
// every other role mounts the compile router directly
// (single-service dev + compiler-worker).
if (isMainRole()) {
  // Execution paths — owned by the compiler-worker. Auth policy mirrors
  // routes/compile.js: guest compile stays public; flash/ports require
  // protectRoute (401s surface from the worker, enforced again there).
  router.post('/compile', proxyCompileToWorker);
  router.post('/compile/async', proxyCompileToWorker);
  router.get('/compile/jobs/:jobId', proxyCompileToWorker);
  router.post('/compile/diagnostics', proxyCompileToWorker);
  router.post('/compile/flash', protectRoute, proxyCompileToWorker);
  router.get('/compile/ports', protectRoute, proxyCompileToWorker);
  // Library search/install/list stay local (shared volume + index service).
  router.use('/compile', compileRoutes);
} else {
  router.use('/compile', compileRoutes);
}
router.use('/classroom', classroomRoutes);
router.use('/classrooms', classroomRoutes);
router.use('/progress', progressRouter);
router.use('/gamification', gamificationRouter);
router.use('/project-bank', projectBankRouter);
router.use('/community', communityRouter);
router.use('/projects', projectRouter);
import adventureMapsRouter from './adventureMaps.js';

router.use('/adventure-maps', adventureMapsRouter);
router.use('/certificates', certificateRouter);
router.use('/firmware', firmwareRoutes);
router.use('/campus', campusRoutes);
router.use('/institute', instituteRoutes);
router.use('/admin/institutes', requireDbReady);
router.get('/admin/institutes', protectRoute, requireAdmin, listAdminInstitutes);
router.post('/admin/institutes', protectRoute, requireAdmin, createInstitute);
router.get('/admin/institutes/graph', protectRoute, requireAdmin, getAdminInstituteGraph);
router.post('/admin/institutes/:id/managers', protectRoute, requireAdmin, addAdminInstituteManager);
router.post('/admin/institutes/:id/teachers', protectRoute, requireAdmin, addAdminInstituteTeacher);
router.post('/admin/institutes/:id/students', protectRoute, requireAdmin, addAdminInstituteStudent);
router.patch('/admin/institutes/nodes/:nodeType/:nodeId', protectRoute, requireAdmin, patchAdminInstituteNode);

// Public System Status (for landing page)
router.get('/public/system-status', getPublicSystemStatus);
router.get('/public/maintenance-status', getMaintenanceStatus);

export default router;
