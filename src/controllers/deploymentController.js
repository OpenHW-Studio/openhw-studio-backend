import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';

// GitHub API configuration
const GITHUB_TOKEN = process.env.GITHUB_ADMIN_TOKEN;
const GITHUB_OWNER = process.env.GITHUB_OWNER || 'your-github-username'; // Needs to be configured by user
const GITHUB_REPO_FRONTEND = process.env.GITHUB_REPO_FRONTEND || 'OpenHW-studio-frontend';
const GITHUB_REPO_BACKEND = process.env.GITHUB_REPO_BACKEND || 'openhw-studio-backend';

const headers = {
    'Accept': 'application/vnd.github.v3+json',
    'Authorization': `Bearer ${GITHUB_TOKEN}`,
    'X-GitHub-Api-Version': '2022-11-28'
};

const ALLOWED_REPOS = [
    GITHUB_REPO_FRONTEND,
    GITHUB_REPO_BACKEND,
    'simulator-emulator',
    'simulator-examples',
    'openhw-docs'
];

const WEBHOOK_SECRET = process.env.DEPLOY_WEBHOOK_SECRET;

const fetchWithTimeout = async (url, options = {}, timeout = 8000) => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(id);
        return response;
    } catch (e) {
        clearTimeout(id);
        throw e;
    }
};

/**
 * Fetch pending deployments and their preceding smoke test logs
 */
export const getPendingDeployments = async (req, res) => {
    if (!GITHUB_TOKEN) {
        return res.status(500).json({ error: 'GITHUB_ADMIN_TOKEN is not configured on the server.' });
    }

    try {
        const fetchRuns = async (repo) => {
            // Fetch workflow runs that are 'waiting'
            const response = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs?status=waiting`, { headers });
            
            if (!response.ok) {
                console.error(`GitHub API error for ${repo}:`, await response.text());
                return [];
            }

            const data = await response.json();
            
            // For each run, fetch its jobs to get test results
            const runsWithJobs = await Promise.all(data.workflow_runs.map(async (run) => {
                const jobsResponse = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run.id}/jobs`, { headers });
                const jobsData = jobsResponse.ok ? await jobsResponse.json() : { jobs: [] };
                
                return {
                    id: run.id,
                    repo: repo,
                    name: run.name,
                    head_branch: run.head_branch,
                    head_sha: run.head_sha || run.head_commit?.id,
                    head_commit: run.head_commit?.id,
                    commit_message: run.head_commit?.message,
                    commits: run.head_commit ? [{ message: run.head_commit.message, id: run.head_commit.id, author: run.head_commit.author?.name }] : [],
                    status: run.status,
                    created_at: run.created_at,
                    jobs: jobsData.jobs.map(job => ({
                        name: job.name,
                        status: job.status,
                        conclusion: job.conclusion,
                        html_url: job.html_url
                    }))
                };
            }));
            return runsWithJobs;
        };

        const frontendRuns = await fetchRuns(GITHUB_REPO_FRONTEND);
        const backendRuns = await fetchRuns(GITHUB_REPO_BACKEND);

        res.json({
            success: true,
            pending: [...frontendRuns, ...backendRuns]
        });

    } catch (error) {
        console.error('Error fetching deployments:', error);
        res.status(500).json({ error: 'Failed to fetch deployments from GitHub.' });
    }
};

/**
 * Approve a pending deployment
 */
export const approveDeployment = async (req, res) => {
    const { run_id, repo, environment } = req.body;

    if (!run_id || !repo || !environment) {
        return res.status(400).json({ error: 'run_id, repo, and environment are required.' });
    }

    try {
        // Find the pending deployment for the run
        const pendingResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run_id}/pending_deployments`, { headers });
        
        if (!pendingResp.ok) {
            return res.status(500).json({ error: 'Failed to fetch pending deployment details.' });
        }

        const pendingData = await pendingResp.json();
        const envId = pendingData[0]?.environment?.id;

        if (!envId) {
            return res.status(404).json({ error: 'No pending deployment found for this run.' });
        }

        // Approve it
        const approveResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run_id}/pending_deployments`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                environment_ids: [envId],
                state: 'approved',
                comment: 'Approved via Admin Dashboard'
            })
        });

        if (!approveResp.ok) {
            const err = await approveResp.text();
            console.error('Approval failed:', err);
            return res.status(500).json({ error: 'Failed to approve deployment on GitHub.', details: err });
        }

        res.json({ success: true, message: 'Deployment approved and started.' });

    } catch (error) {
        console.error('Error approving deployment:', error);
        res.status(500).json({ error: 'Internal server error during approval.' });
    }
};

/**
 * Reject a pending deployment
 */
export const rejectDeployment = async (req, res) => {
    const { run_id, repo, environment } = req.body;

    if (!run_id || !repo || !environment) {
        return res.status(400).json({ error: 'run_id, repo, and environment are required.' });
    }

    try {
        const pendingResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run_id}/pending_deployments`, { headers });
        
        if (!pendingResp.ok) {
            return res.status(500).json({ error: 'Failed to fetch pending deployment details.' });
        }

        const pendingData = await pendingResp.json();
        const envId = pendingData[0]?.environment?.id;

        if (!envId) {
            return res.status(404).json({ error: 'No pending deployment found for this run.' });
        }

        const rejectResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run_id}/pending_deployments`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                environment_ids: [envId],
                state: 'rejected',
                comment: 'Rejected via Admin Dashboard'
            })
        });

        if (!rejectResp.ok) {
            const err = await rejectResp.text();
            console.error('Rejection failed:', err);
            return res.status(500).json({ error: 'Failed to reject deployment on GitHub.', details: err });
        }

        res.json({ success: true, message: 'Deployment rejected.' });

    } catch (error) {
        console.error('Error rejecting deployment:', error);
        res.status(500).json({ error: 'Internal server error during rejection.' });
    }
};

let deploymentNotifications = [];

/**
 * Webhook endpoint for sub-repos to notify the backend of changes
 */
export const notifyChange = (req, res) => {
    const { repo, prTitle, prDescription, filesChanged, secret } = req.body;

    // SECURITY: fail CLOSED. Previously the secret check was skipped
    // entirely when DEPLOY_WEBHOOK_SECRET was unset, leaving this
    // unauthenticated route open to dashboard spoofing + unbounded
    // in-memory notification growth in any deploy that forgot the env var.
    if (!WEBHOOK_SECRET) {
        if (process.env.NODE_ENV === 'production') {
            return res.status(503).json({ error: 'Webhook secret is not configured on the server.' });
        }
    } else {
        const provided = Buffer.from(String(secret || ''));
        const expected = Buffer.from(WEBHOOK_SECRET);
        if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
            return res.status(401).json({ error: 'Invalid webhook secret.' });
        }
    }

    if (!repo || !ALLOWED_REPOS.includes(repo)) {
        return res.status(400).json({ error: 'Invalid or restricted repository.' });
    }

    const newNotification = {
        id: Date.now().toString(),
        repo,
        prTitle: prTitle || 'Update detected',
        prDescription: prDescription || '',
        filesChanged: filesChanged || [],
        timestamp: new Date().toISOString()
    };

    deploymentNotifications.push(newNotification);
    // SECURITY: bound the in-memory list (oldest dropped) so repeated
    // webhook calls cannot grow server memory without limit.
    if (deploymentNotifications.length > 200) {
        deploymentNotifications = deploymentNotifications.slice(-200);
    }
    res.json({ success: true, message: 'Notification received.' });
};

/**
 * Get pending sub-repo change notifications
 */
export const getNotifications = (req, res) => {
    res.json({ success: true, notifications: deploymentNotifications });
};

/**
 * Dismiss a sub-repo change notification
 */
export const dismissNotification = (req, res) => {
    const { id } = req.params;
    deploymentNotifications = deploymentNotifications.filter(n => n.id !== id);
    res.json({ success: true, message: 'Notification dismissed.' });
};

const DEPLOY_BRANCH = process.env.DEPLOY_BRANCH || 'develop';

/**
 * Trigger a rebuild of the main repos from the dashboard
 */
export const triggerBuild = async (req, res) => {
    const { target_repo, notification_id } = req.body;

    if (!target_repo || !ALLOWED_REPOS.includes(target_repo)) {
        return res.status(400).json({ error: 'Invalid or restricted repository.' });
    }

    try {
        const response = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${target_repo}/actions/workflows/deploy.yml/dispatches`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ref: DEPLOY_BRANCH })
        });

        if (!response.ok) {
            const err = await response.text();
            return res.status(500).json({ error: 'Failed to trigger build.', details: err });
        }

        // Clear notification if provided
        if (notification_id) {
            deploymentNotifications = deploymentNotifications.filter(n => n.id !== notification_id);
        }

        res.json({ success: true, message: `Build triggered for ${target_repo}. It will appear in pending deployments once tests pass.` });
    } catch (error) {
         console.error('Error triggering build:', error);
         res.status(500).json({ error: 'Internal server error.' });
    }
};

/**
 * Trigger a manual rollback to a specific Docker image tag.
 * NOTE: rollback.yml only rolls the `backend` service today. The admin UI
 * passes just a repo name, so compiler-worker rollbacks still need a manual
 * `docker compose pull compiler-worker && up -d` on the host.
 */
export const rollbackDeployment = async (req, res) => {
    const { repo, image_tag } = req.body;

    if (!repo || !ALLOWED_REPOS.includes(repo) || !image_tag) {
        return res.status(400).json({ error: 'Invalid repo or missing image_tag.' });
    }

    try {
        const response = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/workflows/rollback.yml/dispatches`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ref: DEPLOY_BRANCH,
                inputs: {
                    image_tag: image_tag
                }
            })
        });

        if (!response.ok) {
            const err = await response.text();
            return res.status(500).json({ error: 'Failed to trigger rollback dispatch.', details: err });
        }

        res.json({ success: true, message: `Rollback triggered for ${repo} to tag ${image_tag}.` });
    } catch (error) {
         console.error('Error rolling back:', error);
         res.status(500).json({ error: 'Internal server error during rollback.' });
    }
};

/**
 * Fetch logs for a specific workflow run job
 */
export const getWorkflowLogs = async (req, res) => {
    const { repo, run_id } = req.query;

    if (!repo || !run_id) {
        return res.status(400).json({ error: 'repo and run_id are required.' });
    }

    try {
        // 1. Get jobs for this run
        const jobsResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/runs/${run_id}/jobs`, { headers });
        if (!jobsResp.ok) throw new Error('Failed to fetch jobs');
        
        const { jobs } = await jobsResp.json();
        const activeJob = jobs.find(j => j.status === 'in_progress' || j.status === 'completed');
        
        if (!activeJob) return res.json({ logs: ['Awaiting job initiation...'] });

        // 2. Fetch logs for the job
        const logsResp = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}/actions/jobs/${activeJob.id}/logs`, { headers });
        
        if (!logsResp.ok) {
            // Logs might not be ready yet
            return res.json({ logs: ['Connecting to GitHub runner...', 'Awaiting output stream...'] });
        }

        const text = await logsResp.text();
        const lines = text.split('\n').map(line => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s/, '')); // Strip timestamps
        
        res.json({ success: true, logs: lines.slice(-200) }); // Return last 200 lines

    } catch (error) {
        console.error('Error fetching workflow logs:', error);
        res.status(500).json({ error: 'Failed to fetch logs from GitHub.' });
    }
};
