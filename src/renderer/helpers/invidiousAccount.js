import store from '../store/index'
import { MAIN_PROFILE_ID } from '../../constants'
import { deepCopy } from './utils'
import { processToBeAddedPlaylistVideo } from './playlists'

/*
 * Invidious account integration.
 *
 * Logging in opens the instance's own login page in a separate window (main process),
 * the resulting `SID` session cookie is stored in the (non-exportable) settings
 * and sent along with requests to the authenticated Invidious API.
 *
 * Syncing is one-way (Invidious -> FreeTube):
 * - subscriptions are added to the main ("All Channels") profile, nothing is removed
 * - watch history entries missing from FreeTube are added, existing entries are kept as is
 * - every Invidious playlist is mirrored into a FreeTube playlist with the ID `invidious-<playlistId>`
 */

export const INVIDIOUS_PLAYLIST_ID_PREFIX = 'invidious-'

const VIDEO_ID_REGEX = /^[\w-]{11}$/
const PLAYLIST_ID_REGEX = /^[\w-]+$/

const HISTORY_PAGE_SIZE = 200
const HISTORY_MAX_PAGES = 500
const PLAYLIST_MAX_PAGES = 200
const VIDEO_INFO_CONCURRENCY = 4

export class InvidiousAccountAuthError extends Error {
  constructor(message = 'Invidious session is invalid or expired') {
    super(message)
    this.name = 'InvidiousAccountAuthError'
  }
}

export function isInvidiousAccountSupported() {
  return !!process.env.IS_ELECTRON
}

export function isLoggedInToInvidious() {
  return store.getters.getInvidiousAccountSid !== '' && store.getters.getInvidiousAccountInstance !== ''
}

/**
 * Returns the HTTP basic auth header of the current instance,
 * but only if the account instance is the same one, so the credentials aren't leaked to another server
 * @param {string} instanceUrl
 */
function getBasicAuthorization(instanceUrl) {
  if (store.getters.getCurrentInvidiousInstanceUrl === instanceUrl) {
    return store.getters.getCurrentInvidiousInstanceAuthorization
  }

  return null
}

/**
 * Opens the Invidious login window for the currently selected Invidious instance.
 * @returns {Promise<boolean>} true if the login was successful
 */
export async function loginToInvidious() {
  if (!isInvidiousAccountSupported()) {
    return false
  }

  const instanceUrl = store.getters.getCurrentInvidiousInstanceUrl

  if (!instanceUrl) {
    throw new Error('No Invidious instance selected')
  }

  const sid = await window.ftElectron.invidiousAccountLogin(instanceUrl, getBasicAuthorization(instanceUrl))

  if (!sid) {
    return false
  }

  await saveInvidiousSession(instanceUrl, sid)

  return true
}

/**
 * @param {string} instanceUrl
 * @param {string} sid
 */
export async function saveInvidiousSession(instanceUrl, sid) {
  await store.dispatch('updateInvidiousAccountInstance', instanceUrl.replace(/\/$/, ''))
  await store.dispatch('updateInvidiousAccountSid', sid.trim())
}

export async function logoutFromInvidious() {
  await store.dispatch('updateInvidiousAccountSid', '')
  await store.dispatch('updateInvidiousAccountInstance', '')
  await store.dispatch('updateInvidiousAccountLastSync', 0)
}

/**
 * @param {string} path
 * @param {Record<string, string | number>} [query]
 */
async function accountFetch(path, query = {}) {
  const instanceUrl = store.getters.getInvidiousAccountInstance
  const sid = store.getters.getInvidiousAccountSid

  const { status, body } = await window.ftElectron.invidiousAccountFetch(
    instanceUrl,
    sid,
    getBasicAuthorization(instanceUrl),
    path,
    query
  )

  if (status === 401 || status === 403) {
    let message
    try {
      message = JSON.parse(body).error
    } catch { }

    if (path.startsWith('/api/v1/auth/')) {
      throw new InvidiousAccountAuthError(message)
    }

    throw new Error(message ?? `HTTP ${status}`)
  }

  let json
  try {
    json = JSON.parse(body)
  } catch {
    throw new Error(`Unexpected response from Invidious (HTTP ${status}) for ${path}`)
  }

  if (status >= 400 || (json && typeof json === 'object' && !Array.isArray(json) && json.error !== undefined)) {
    throw new Error(json?.error ?? `HTTP ${status}`)
  }

  return json
}

/**
 * Checks that the stored session is still valid
 * @returns {Promise<boolean>}
 */
export async function checkInvidiousSession() {
  try {
    await accountFetch('/api/v1/auth/preferences')
    return true
  } catch (error) {
    if (error instanceof InvidiousAccountAuthError) {
      return false
    }

    throw error
  }
}

/**
 * Runs `worker` over `items` with limited concurrency.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} worker
 * @param {(done: number) => void} [onItemDone]
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, concurrency, worker, onItemDone) {
  const results = new Array(items.length)
  let nextIndex = 0
  let done = 0

  const runner = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      try {
        results[index] = await worker(items[index])
      } catch (error) {
        results[index] = error instanceof Error ? error : new Error(String(error))
      }

      done++
      onItemDone?.(done)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner))

  return results
}

// #region Subscriptions

/**
 * @returns {Promise<number>} number of newly added channels
 */
async function syncSubscriptions() {
  /** @type {{ author: string, authorId: string }[]} */
  const invidiousSubscriptions = await accountFetch('/api/v1/auth/subscriptions')

  if (!Array.isArray(invidiousSubscriptions)) {
    throw new Error('Unexpected subscriptions response from Invidious')
  }

  const profileList = store.getters.getProfileList
  const mainProfile = deepCopy(profileList.find(profile => profile._id === MAIN_PROFILE_ID) ?? profileList[0])

  const subscribedIds = new Set(mainProfile.subscriptions.map(channel => channel.id))
  const newSubscriptions = []

  for (const { author, authorId } of invidiousSubscriptions) {
    if (typeof authorId !== 'string' || !authorId.startsWith('UC') || subscribedIds.has(authorId)) {
      continue
    }

    subscribedIds.add(authorId)
    newSubscriptions.push({
      id: authorId,
      name: typeof author === 'string' ? author : authorId,
      thumbnail: null
    })
  }

  if (newSubscriptions.length > 0) {
    mainProfile.subscriptions = mainProfile.subscriptions.concat(newSubscriptions)
    await store.dispatch('updateProfile', mainProfile)
  }

  return newSubscriptions.length
}

// #endregion Subscriptions

// #region History

/**
 * @returns {Promise<string[]>} watched video IDs, most recent first
 */
async function fetchInvidiousHistory() {
  const seen = new Set()
  const videoIds = []

  for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
    const batch = await accountFetch('/api/v1/auth/history', { page, max_results: HISTORY_PAGE_SIZE })

    if (!Array.isArray(batch) || batch.length === 0) {
      break
    }

    for (const videoId of batch) {
      if (typeof videoId === 'string' && VIDEO_ID_REGEX.test(videoId) && !seen.has(videoId)) {
        seen.add(videoId)
        videoIds.push(videoId)
      }
    }

    if (batch.length < HISTORY_PAGE_SIZE) {
      break
    }
  }

  return videoIds
}

/**
 * @param {string} videoId
 */
async function fetchVideoMetadata(videoId) {
  return await accountFetch(`/api/v1/videos/${videoId}`)
}

/**
 * @param {(percentage: number) => void} onProgress
 * @returns {Promise<{ added: number, failed: number }>}
 */
async function syncHistory(onProgress) {
  const invidiousHistory = await fetchInvidiousHistory()

  const existingHistory = store.getters.getHistoryCacheById
  const missingVideoIds = invidiousHistory.filter(videoId => !Object.hasOwn(existingHistory, videoId))

  if (missingVideoIds.length === 0) {
    return { added: 0, failed: 0 }
  }

  const metadata = await mapWithConcurrency(
    missingVideoIds,
    VIDEO_INFO_CONCURRENCY,
    fetchVideoMetadata,
    (done) => onProgress((done / missingVideoIds.length) * 100)
  )

  // Invidious doesn't store when a video was watched, only the order,
  // so the imported entries get synthetic timestamps that preserve that order
  const now = Date.now()
  const positionById = new Map(invidiousHistory.map((videoId, index) => [videoId, index]))

  // deep copy so we don't get errors from Electron when we try to pass reactive objects through the IPC channels
  const historyItems = new Map(deepCopy(Object.entries(existingHistory)))
  let added = 0
  let failed = 0

  missingVideoIds.forEach((videoId, index) => {
    const video = metadata[index]

    if (video instanceof Error || !video || typeof video.title !== 'string') {
      failed++
      return
    }

    historyItems.set(videoId, {
      videoId,
      title: video.title,
      author: video.author ?? '',
      authorId: video.authorId ?? '',
      published: typeof video.published === 'number' ? video.published * 1000 : 0,
      description: video.description ?? '',
      viewCount: video.viewCount ?? 0,
      lengthSeconds: video.lengthSeconds ?? 0,
      watchProgress: 0,
      timeWatched: now - (positionById.get(videoId) * 1000),
      isLive: !!video.liveNow,
      type: 'video',
    })
    added++
  })

  if (added > 0) {
    await store.dispatch('overwriteHistory', historyItems)
  }

  return { added, failed }
}

// #endregion History

// #region Playlists

/**
 * @param {any} video
 */
function toFreeTubePlaylistVideo(video) {
  return {
    videoId: video.videoId,
    title: video.title ?? '',
    author: video.author ?? '',
    authorId: video.authorId ?? '',
    lengthSeconds: video.lengthSeconds ?? 0,
    type: 'video',
  }
}

/**
 * Fetches every video of an Invidious playlist, including private ones (thanks to the session cookie).
 * @param {{ playlistId: string, videos?: any[] }} playlist
 */
async function fetchAllPlaylistVideos(playlist) {
  const videos = []
  const seenKeys = new Set()

  try {
    for (let page = 1; page <= PLAYLIST_MAX_PAGES; page++) {
      const response = await accountFetch(`/api/v1/playlists/${playlist.playlistId}`, { page })
      const pageVideos = Array.isArray(response.videos) ? response.videos : []

      let newCount = 0
      for (const video of pageVideos) {
        const key = video.indexId ?? `${video.index}:${video.videoId}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          videos.push(video)
          newCount++
        }
      }

      if (newCount === 0 || (typeof response.videoCount === 'number' && videos.length >= response.videoCount)) {
        break
      }
    }
  } catch (error) {
    // fall back to the (possibly truncated) list included in /api/v1/auth/playlists
    console.error(`Failed to fetch all videos of Invidious playlist ${playlist.playlistId}`, error)

    if (videos.length === 0 && Array.isArray(playlist.videos)) {
      return playlist.videos
    }
  }

  if (videos.every(video => typeof video.index === 'number')) {
    videos.sort((a, b) => a.index - b.index)
  }

  return videos
}

/**
 * @returns {Promise<{ created: number, updated: number }>}
 */
async function syncPlaylists() {
  const invidiousPlaylists = await accountFetch('/api/v1/auth/playlists')

  if (!Array.isArray(invidiousPlaylists)) {
    throw new Error('Unexpected playlists response from Invidious')
  }

  const newPlaylists = []
  let updated = 0

  for (const invidiousPlaylist of invidiousPlaylists) {
    if (typeof invidiousPlaylist.playlistId !== 'string' || !PLAYLIST_ID_REGEX.test(invidiousPlaylist.playlistId)) {
      continue
    }

    const invidiousVideos = (await fetchAllPlaylistVideos(invidiousPlaylist))
      .filter(video => typeof video.videoId === 'string' && VIDEO_ID_REGEX.test(video.videoId))

    const playlistId = INVIDIOUS_PLAYLIST_ID_PREFIX + invidiousPlaylist.playlistId
    const playlistName = (invidiousPlaylist.title || invidiousPlaylist.playlistId).trim()
    const description = typeof invidiousPlaylist.description === 'string' ? invidiousPlaylist.description : ''

    const existingPlaylist = store.getters.getPlaylist(playlistId)

    if (existingPlaylist === undefined) {
      const now = Date.now()
      newPlaylists.push({
        _id: playlistId,
        playlistName,
        description,
        protected: false,
        videos: invidiousVideos.map((video, index) => {
          const videoData = toFreeTubePlaylistVideo(video)
          // keep the Invidious order when FreeTube sorts by date added
          videoData.timeAdded = now - (invidiousVideos.length - index)
          processToBeAddedPlaylistVideo(videoData)
          return videoData
        })
      })
      continue
    }

    // Mirror the Invidious playlist, reusing the existing entries so that playlistItemId and timeAdded stay stable
    const remainingExisting = new Map()
    for (const video of existingPlaylist.videos) {
      const list = remainingExisting.get(video.videoId)
      if (list) {
        list.push(video)
      } else {
        remainingExisting.set(video.videoId, [video])
      }
    }

    const now = Date.now()
    const mirroredVideos = invidiousVideos.map((video, index) => {
      const reusable = remainingExisting.get(video.videoId)?.shift()
      if (reusable) {
        return deepCopy(reusable)
      }

      const videoData = toFreeTubePlaylistVideo(video)
      videoData.timeAdded = now - (invidiousVideos.length - index)
      processToBeAddedPlaylistVideo(videoData)
      return videoData
    })

    const unchanged = existingPlaylist.playlistName === playlistName &&
      (existingPlaylist.description ?? '') === description &&
      existingPlaylist.videos.length === mirroredVideos.length &&
      existingPlaylist.videos.every((video, index) => video.playlistItemId === mirroredVideos[index].playlistItemId)

    if (!unchanged) {
      await store.dispatch('updatePlaylist', {
        _id: playlistId,
        playlistName,
        description,
        videos: mirroredVideos
      })
      updated++
    }
  }

  if (newPlaylists.length > 0) {
    await store.dispatch('addPlaylists', newPlaylists)
  }

  return { created: newPlaylists.length, updated }
}

// #endregion Playlists

let syncInProgress = false

export function isInvidiousSyncInProgress() {
  return syncInProgress
}

/**
 * @param {{ subscriptions?: boolean, history?: boolean, playlists?: boolean }} [options]
 * @returns {Promise<{
 *   subscriptions: number | null,
 *   history: { added: number, failed: number } | null,
 *   playlists: { created: number, updated: number } | null,
 *   errors: { part: 'subscriptions' | 'history' | 'playlists', error: Error }[]
 * }>}
 */
export async function syncFromInvidious(options = {}) {
  if (!isLoggedInToInvidious()) {
    throw new InvidiousAccountAuthError('Not logged in to Invidious')
  }

  if (syncInProgress) {
    throw new Error('An Invidious sync is already running')
  }

  const {
    subscriptions = store.getters.getInvidiousAccountSyncSubscriptions,
    history = store.getters.getInvidiousAccountSyncHistory,
    playlists = store.getters.getInvidiousAccountSyncPlaylists,
  } = options

  syncInProgress = true

  const result = { subscriptions: null, history: null, playlists: null, errors: [] }

  try {
    if (!(await checkInvidiousSession())) {
      throw new InvidiousAccountAuthError()
    }

    store.commit('setShowProgressBar', true)
    store.commit('setProgressBarPercentage', 0)

    if (subscriptions) {
      try {
        result.subscriptions = await syncSubscriptions()
      } catch (error) {
        console.error('Invidious subscription sync failed', error)
        result.errors.push({ part: 'subscriptions', error })
      }
    }

    if (playlists) {
      try {
        result.playlists = await syncPlaylists()
      } catch (error) {
        console.error('Invidious playlist sync failed', error)
        result.errors.push({ part: 'playlists', error })
      }
    }

    if (history) {
      try {
        result.history = await syncHistory((percentage) => {
          store.commit('setProgressBarPercentage', percentage)
        })
      } catch (error) {
        console.error('Invidious history sync failed', error)
        result.errors.push({ part: 'history', error })
      }
    }

    if (result.errors.length === 0) {
      await store.dispatch('updateInvidiousAccountLastSync', Date.now())
    }

    return result
  } finally {
    store.commit('setShowProgressBar', false)
    syncInProgress = false
  }
}
