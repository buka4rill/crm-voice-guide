const KEY = 'crm-voice-guide-owner'

/**
 * Lets the demo's owner tag their own sessions in the logs, so sessions from
 * anyone else (e.g. reviewers) stand out. Open the site once with ?me=1 to
 * mark this browser, ?me=0 to unmark it. Stored only in this browser.
 */
export function readOwnerFlag(): boolean {
  try {
    const url = new URL(window.location.href)
    const me = url.searchParams.get('me')
    if (me === '1') localStorage.setItem(KEY, '1')
    if (me === '0') localStorage.removeItem(KEY)
    if (me !== null) {
      // Drop the parameter so a copied link never marks someone else's browser.
      url.searchParams.delete('me')
      window.history.replaceState(null, '', url.toString())
    }
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false // storage blocked (private mode etc.): treat as a visitor
  }
}
