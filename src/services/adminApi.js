import axios from 'axios'

const adminApi = axios.create({
  baseURL: '/admin',
  withCredentials: true,
  timeout: 15000,
  headers: { 'Content-Type': 'application/json' },
})

export function normalizeError(error) {
  if (error.response) {
    const { status } = error.response
    const data = error.response.data
    return { status, message: data?.error || data?.message || error.message || 'An error occurred', details: data, isNetworkError: false }
  } else if (error.request) {
    return { status: null, message: 'Network error', details: {}, isNetworkError: true }
  }
  return { status: null, message: error.message || 'Unknown error', details: {}, isNetworkError: false }
}

adminApi.interceptors.request.use((config) => config, (error) => Promise.reject(normalizeError(error)))

// The panel is reachable by client-side navigation (the rail links to /admin),
// so nothing asks the server whether there is an admin session until the first
// request comes back 401. One redirect for the whole burst — a tab fires many
// requests in parallel and every one of them fails together.
let redirectingToLogin = false
function goToAdminLogin() {
  if (redirectingToLogin) return
  if (window.location.pathname === '/admin/login') return
  redirectingToLogin = true
  window.location.href = '/admin/login'
}

adminApi.interceptors.response.use(
  (response) => response,
  (error) => {
    const normalized = normalizeError(error)
    if (normalized.status === 401) goToAdminLogin()
    else if (normalized.status === 403) console.warn('[403] Insufficient permissions')
    else if (normalized.status === 500) console.error('[500] Server error')
    return Promise.reject(normalized)
  },
)

/** Admin Status (polled for updates) */
export const adminStatus = {
  get: () => adminApi.get('/status'),
}

/** Update Check (current vs latest GitHub release) */
export const adminUpdate = {
  getStatus: () => adminApi.get('/update-status'),
}

/** Library Sync */
export const adminSync = {
  start: () => adminApi.post('/sync/library'),
  autoEnable: () => adminApi.post('/sync/auto/enable'),
  autoDisable: () => adminApi.post('/sync/auto/disable'),
  watchedSync: (userId) => adminApi.post(`/sync/watched/${userId}`),
  getLibraries: () => adminApi.get('/sync/libraries'),
  setLibraries: (sections) => adminApi.post('/sync/libraries', { sections }),
}

/** Theme Color */
export const adminTheme = {
  getColor: () => adminApi.get('/theme/color'),
  setColor: (color) => adminApi.post('/theme/color', { color }),
}

/** Settings */
export const adminSettings = {
  getWatchlistMode: () => adminApi.get('/settings/watchlist-mode'),
  setWatchlistMode: (mode) => adminApi.post('/settings/watchlist-mode', { mode }),
  setLogging: (enabled) => adminApi.post('/settings/logging', { enabled }),
  setOwnerUser: (userId) => adminApi.post('/settings/owner-user', { userId }),
  setAutoApprove: (movies, tv) => adminApi.post('/settings/auto-approve', { movies, tv }),
  getAutoApprove: () => adminApi.get('/settings/auto-approve'),
  setAutoRequest: (type, enabled) => adminApi.post('/settings/auto-request', { type, enabled }),
  setDiscordAvatar: (imageDataUri, clear) => adminApi.post('/settings/discord-avatar', { imageDataUri, clear }),
  generateApiKey: () => adminApi.post('/settings/generate-api-key'),
}

/** Request Limits */
export const adminRequestLimits = {
  getGlobal: () => adminApi.get('/request-limits/global'),
  setGlobal: (data) => adminApi.post('/request-limits/global', data),
  setUser: (data) => adminApi.post('/request-limits/user', data),
}

/** Users */
export const adminUsers = {
  getList: (page = 1, perPage = 10) => adminApi.get('/users', { params: { page, perPage } }),
  clearAllWatched: () => adminApi.post('/cache/clear/watched'),
  clearAllDismissals: () => adminApi.post('/cache/clear/dismissals'),
  clearRecCache: () => adminApi.post('/cache/clear/recommendations'),
  clearUserWatched: (userId) => adminApi.post(`/cache/clear/watched/${userId}`),
  clearUserDismissals: (userId) => adminApi.post(`/cache/clear/dismissals/${userId}`),
  clearUserRequests: (userId) => adminApi.delete(`/users/${userId}/requests`),
}

/** User Settings */
export const adminUserSettings = {
  get: (userId) => adminApi.get(`/users/${userId}/settings`),
  set: (userId, data) => adminApi.post(`/users/${userId}/settings`, data),
  bulkSet: (data) => adminApi.post('/users/bulk-settings', data),
}

/** Connections */
export const adminConnections = {
  save: (data) => adminApi.post('/connections/save', data),
  settings: () => adminApi.get('/connections/settings'),
  reveal: () => adminApi.get('/connections/reveal'),
  test: (serviceName, data) => adminApi.post(`/connections/test/${serviceName}`, data),
  getQualityProfiles: (service, params = {}) => adminApi.get(`/connections/quality-profiles/${service}`, { params }),
  getSonarrRootFolders: () => adminApi.get('/connections/root-folders/sonarr'),
  setupTuberrSonarr: () => adminApi.post('/connections/tuberr/setup-sonarr'),
  regenerateTuberrKey: () => adminApi.post('/connections/tuberr/regenerate-key'),
  setDefaultService: (service) => adminApi.post('/connections/save', { default_request_service: service }),
  setDirectRequestAccess: (adminOnly) => adminApi.post('/connections/save', { direct_request_access: adminOnly ? '1' : '0' }),
}

/** Tuberr (YouTube downloader) — proxied through /admin/tuberr/* */
export const adminTuberr = {
  health: () => adminApi.get('/tuberr/health'),
  setConfig: (data) => adminApi.put('/tuberr/config', data),
  getMappings: () => adminApi.get('/tuberr/mappings'),
  getMapping: (id) => adminApi.get(`/tuberr/mappings/${id}`),
  createMapping: (data) => adminApi.post('/tuberr/mappings', data),
  deleteMapping: (id) => adminApi.delete(`/tuberr/mappings/${id}`),
  refreshMapping: (id) => adminApi.post(`/tuberr/mappings/${id}/refresh`),
  detectChannel: (id) => adminApi.post(`/tuberr/mappings/${id}/detect-channel`),
  setMatch: (id, season, episode, videoId) => adminApi.put(`/tuberr/mappings/${id}/matches/${season}/${episode}`, { videoId }),
  searchEpisode: (id, season, episode) => adminApi.post(`/tuberr/mappings/${id}/search-episode`, { season, episode }),
  searchChannels: (q) => adminApi.get('/tuberr/youtube/channels', { params: { q } }),
  getDownloads: () => adminApi.get('/tuberr/downloads'),
  // T14 dashboard: live status, process logs, options, mapping states, skips
  getStatus: () => adminApi.get('/tuberr/status'),
  getLogs: () => adminApi.get('/tuberr/logs'),
  getConfig: () => adminApi.get('/tuberr/config'),
  updateMapping: (id, data) => adminApi.put(`/tuberr/mappings/${id}`, data),
  setEpisodeSkip: (id, season, episode, data) => adminApi.put(`/tuberr/mappings/${id}/matches/${season}/${episode}`, data),
  refreshAll: () => adminApi.post('/tuberr/refresh'),
  runJanitor: () => adminApi.post('/tuberr/janitor/run'),
  healthCheck: () => adminApi.post('/tuberr/health-check'),
}

/** Plex OAuth */
export const adminPlex = {
  getAuthUrl: () => adminApi.get('/plex/auth-url'),
  checkPin: (pinId) => adminApi.get(`/plex/check-pin/${pinId}`),
}

/** Notification Agents */
export const adminNotifications = {
  broadcast: (message) => adminApi.post('/notifications/broadcast', { message }),
  setDiscord: (data) => adminApi.post('/settings/discord', data),
  testDiscord: (data) => adminApi.post('/settings/discord/test', data),
  setPushover: (data) => adminApi.post('/settings/pushover', data),
  testPushover: (data) => adminApi.post('/settings/pushover/test', data),
  // New agents
  getWebhook: () => adminApi.get('/settings/webhook'),
  setWebhook: (data) => adminApi.post('/settings/webhook', data),
  testWebhook: (data) => adminApi.post('/settings/webhook/test', data),
  getSlack: () => adminApi.get('/settings/slack'),
  setSlack: (data) => adminApi.post('/settings/slack', data),
  testSlack: (data) => adminApi.post('/settings/slack/test', data),
  getGotify: () => adminApi.get('/settings/gotify'),
  setGotify: (data) => adminApi.post('/settings/gotify', data),
  testGotify: (data) => adminApi.post('/settings/gotify/test', data),
  getNtfy: () => adminApi.get('/settings/ntfy'),
  setNtfy: (data) => adminApi.post('/settings/ntfy', data),
  testNtfy: (data) => adminApi.post('/settings/ntfy/test', data),
  getTelegram: () => adminApi.get('/settings/telegram'),
  setTelegram: (data) => adminApi.post('/settings/telegram', data),
  testTelegram: (data) => adminApi.post('/settings/telegram/test', data),
  getPushbullet: () => adminApi.get('/settings/pushbullet'),
  setPushbullet: (data) => adminApi.post('/settings/pushbullet', data),
  testPushbullet: (data) => adminApi.post('/settings/pushbullet/test', data),
  getEmail: () => adminApi.get('/settings/email'),
  setEmail: (data) => adminApi.post('/settings/email', data),
  testEmail: (data) => adminApi.post('/settings/email/test', data),
  getWebpush: () => adminApi.get('/settings/webpush'),
  setWebpush: (data) => adminApi.post('/settings/webpush', data),
  testWebpush: (data) => adminApi.post('/settings/webpush/test', data),
}

/** Agregarr / API Apps */
export const adminAgregarr = {
  getConfig: () => adminApi.get('/agregarr/config'),
  enable: (enabled) => adminApi.post('/agregarr/enable', { enabled }),
  regenerateKey: () => adminApi.post('/agregarr/regenerate-key'),
  deleteServiceUser: (id) => adminApi.delete(`/agregarr/service-users/${id}`),
}

/** Compat */
export const adminCompat = {
  getConfig: () => adminApi.get('/compat/config'),
  enable: (enabled) => adminApi.post('/compat/enable', { enabled }),
  regenerateKey: () => adminApi.post('/compat/regenerate-key'),
}

/** Automation (list sync + deletion profiles) */
export const adminAutomation = {
  getLists: () => adminApi.get('/automation/lists'),
  createList: (data) => adminApi.post('/automation/lists', data),
  updateList: (id, data) => adminApi.put(`/automation/lists/${id}`, data),
  deleteList: (id, deleteCollection) => adminApi.delete(`/automation/lists/${id}`, { params: { deleteCollection: deleteCollection ? 1 : 0 } }),
  syncListNow: (id) => adminApi.post(`/automation/lists/${id}/sync-now`),
  getListItems: (id) => adminApi.get(`/automation/lists/${id}/items`),
  validateList: (data) => adminApi.post('/automation/lists/validate', data, { timeout: 60000 }),
  getPresets: () => adminApi.get('/automation/presets'),
  getCredentials: () => adminApi.get('/automation/credentials'),
  setCredentials: (data) => adminApi.post('/automation/credentials', data),
  lookup: (tmdbId, mediaType) => adminApi.get('/automation/lookup', { params: { tmdbId, mediaType } }),
  getLimits: () => adminApi.get('/automation/limits'),
  setLimits: (limits) => adminApi.post('/automation/limits', limits),
  getExclusions: () => adminApi.get('/automation/exclusions'),
  setExclusions: (exclusions) => adminApi.post('/automation/exclusions', { exclusions }, { timeout: 60000 }),
  quickSync: () => adminApi.post('/automation/quick-sync', {}, { timeout: 300000 }),
  getHubLayout: () => adminApi.get('/automation/hubs', { timeout: 60000 }),
  saveHubLayout: (sectionId, items) => adminApi.put(`/automation/hubs/${sectionId}`, { items }, { timeout: 120000 }),
  applyHubLayout: () => adminApi.post('/automation/hubs/apply', {}, { timeout: 180000 }),
  getProfiles: () => adminApi.get('/automation/profiles'),
  createProfile: (data) => adminApi.post('/automation/profiles', data),
  updateProfile: (id, data) => adminApi.put(`/automation/profiles/${id}`, data),
  deleteProfile: (id) => adminApi.delete(`/automation/profiles/${id}`),
  previewProfile: (id) => adminApi.post(`/automation/profiles/${id}/preview`, {}, { timeout: 60000 }),
  previewDraft: (data) => adminApi.post('/automation/profiles/preview', data, { timeout: 60000 }),
  getLocations: () => adminApi.get('/automation/locations', { timeout: 60000 }),
  getDeletionStatus: () => adminApi.get('/automation/deletion-status'),
  setDeletionSchedule: (runHour) => adminApi.put('/automation/deletion-schedule', { runHour }),
  runNow: () => adminApi.post('/automation/run-now'),
  getCandidates: (params) => adminApi.get('/automation/candidates', { params }),
  approveCandidates: (ids) => adminApi.post('/automation/candidates/approve', { ids }),
  dismissCandidates: (ids) => adminApi.post('/automation/candidates/dismiss', { ids }),
  getHistory: () => adminApi.get('/automation/history'),
  getCategories: () => adminApi.get('/automation/categories'),
  previewCategory: (pack) => adminApi.get(`/automation/categories/${pack}/preview`, { timeout: 120000 }),
  updateCategory: (pack, data) => adminApi.put(`/automation/categories/${pack}`, data, { timeout: 180000 }),
  syncCategory: (pack) => adminApi.post(`/automation/categories/${pack}/sync`),
}

/** DUMB/Riven */
export const adminRiven = {
  save: (data) => adminApi.post('/connections/save', data),
  getConfig: () => adminApi.get('/riven/config'),
  test: (data) => adminApi.post('/riven/config/test', data),
  setMode: (mode) => adminApi.post('/connections/save', { dumb_request_mode: mode }),
}

/** DUMB Traktless guided setup (Admin → Setup) */
export const adminDumbSetup = {
  state: () => adminApi.get('/dumb-setup/state', { timeout: 30000 }),
  saveConnection: (data) => adminApi.post('/dumb-setup/connection', data, { timeout: 30000 }),
  validateDebrid: (provider, apiKey) => adminApi.post('/dumb-setup/debrid/validate', { provider, apiKey }, { timeout: 20000 }),
  capabilities: () => adminApi.get('/dumb-setup/capabilities', { timeout: 20000 }),
  plexLibraries: () => adminApi.get('/dumb-setup/plex/libraries'),
  verifyPlexPath: (path) => adminApi.post('/dumb-setup/plex/verify-path', { path }),
  plexInstructions: (params) => adminApi.get('/dumb-setup/plex/instructions', { params }),
  applyPlex: (plex) => adminApi.post('/dumb-setup/plex/apply', { plex }, { timeout: 60000 }),
  compose: (image) => adminApi.get('/dumb-setup/compose', { params: image ? { image } : {}, responseType: 'text' }),
  install: (data) => adminApi.post('/dumb-setup/install', data, { timeout: 11 * 60 * 1000 }),
  apply: (data) => adminApi.post('/dumb-setup/apply', data, { timeout: 30000 }),
  job: () => adminApi.get('/dumb-setup/job'),
  reset: () => adminApi.post('/dumb-setup/reset'),
}

export default adminApi
