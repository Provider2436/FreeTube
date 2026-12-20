import i18n from '../i18n/index'
import { showToast } from './utils'

/**
 * @param {Awaited<ReturnType<typeof import('./invidiousAccount').syncFromInvidious>>} result
 */
export function showInvidiousSyncResult(result) {
  const t = i18n.global.t
  const parts = []

  if (result.subscriptions !== null) {
    parts.push(t('Settings.Data Settings.Invidious Account.Result Subscriptions', { count: result.subscriptions }))
  }

  if (result.playlists !== null) {
    parts.push(t('Settings.Data Settings.Invidious Account.Result Playlists', {
      created: result.playlists.created,
      updated: result.playlists.updated
    }))
  }

  if (result.history !== null) {
    parts.push(t('Settings.Data Settings.Invidious Account.Result History', { count: result.history.added }))

    if (result.history.failed > 0) {
      parts.push(t('Settings.Data Settings.Invidious Account.Result History Failed', { count: result.history.failed }))
    }
  }

  for (const { part, error } of result.errors) {
    parts.push(`${t('Settings.Data Settings.Invidious Account.Sync Failed')} (${part}): ${error.message ?? error}`)
  }

  showToast(`${t('Settings.Data Settings.Invidious Account.Sync Finished')} ${parts.join(', ')}`, 8000)
}
