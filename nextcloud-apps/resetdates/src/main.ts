/**
 * "Reset dates" in the Files app's actions menu: sets the creation and modification dates of the selected files to
 * now; a folder gets the same, together with everything in it (recursively).
 *
 * Everything goes through WebDAV as the logged-in user, so the server's own permission checks apply: Nextcloud only
 * accepts the PROPPATCH of `{DAV:}lastmodified` (mtime) and `{http://nextcloud.org/ns}creation_time` on items the
 * user may update, and answers 403 for the others (e.g. read-only shares inside a folder). Those are counted as
 * failures and listed in the browser console; the rest are still reset.
 */
import { getRequestToken } from '@nextcloud/auth'
import { emit } from '@nextcloud/event-bus'
import { FileType, type INode, Permission, registerFileAction } from '@nextcloud/files'

const ACTION_ID = 'resetdates'
// Requests in flight at once, so a large folder neither takes forever nor floods the server
const CONCURRENCY = 4

// mdi "clock-outline"
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12,20A8,8 0 0,0 20,12A8,8 0 0,0 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20M12,2A10,10 0 0,1 22,12A10,10 0 0,1 12,22C6.47,22 2,17.5 2,12A10,10 0 0,1 12,2M12.5,7V12.25L17,14.92L16.25,16.15L11,13V7H12.5Z"/></svg>'

/** Limits how many requests run at once. Only the requests take a slot, never the recursion, so it cannot deadlock. */
function limiter(max: number) {
	let active = 0
	const waiting: (() => void)[] = []
	return async <T>(job: () => Promise<T>): Promise<T> => {
		if (active >= max) {
			await new Promise<void>((resolve) => waiting.push(resolve))
		}
		active++
		try {
			return await job()
		} finally {
			active--
			waiting.shift()?.()
		}
	}
}

const limit = limiter(CONCURRENCY)

async function dav(method: string, url: string, body: string, headers: Record<string, string> = {}): Promise<Document> {
	const response = await limit(() => fetch(url, {
		method,
		credentials: 'same-origin',
		headers: {
			requesttoken: getRequestToken() ?? '',
			'Content-Type': 'application/xml; charset=utf-8',
			...headers,
		},
		body,
	}))
	if (response.status !== 207) {
		throw new Error(`${method} ${url}: HTTP ${response.status}`)
	}
	return new DOMParser().parseFromString(await response.text(), 'application/xml')
}

const DAV_NS = 'DAV:'

/** The direct children of a folder: their absolute URLs and whether they are folders themselves. */
async function listChildren(folderUrl: string): Promise<{ url: string, isFolder: boolean }[]> {
	const doc = await dav('PROPFIND', folderUrl, '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>', { Depth: '1' })
	const self = new URL(folderUrl).pathname.replace(/\/$/, '')
	const children: { url: string, isFolder: boolean }[] = []
	for (const response of Array.from(doc.getElementsByTagNameNS(DAV_NS, 'response'))) {
		const href = response.getElementsByTagNameNS(DAV_NS, 'href')[0]?.textContent
		if (!href) {
			continue
		}
		const url = new URL(href, folderUrl)
		// The first response is the folder itself (Sabre may encode it differently, so compare decoded)
		if (decodeURIComponent(url.pathname.replace(/\/$/, '')) === decodeURIComponent(self)) {
			continue
		}
		const isFolder = response.getElementsByTagNameNS(DAV_NS, 'collection').length > 0
		children.push({ url: url.href, isFolder })
	}
	return children
}

/** Sets both dates of one item; throws if the server did not accept both. */
async function setDates(url: string, timestamp: number): Promise<void> {
	const doc = await dav('PROPPATCH', url, `<?xml version="1.0"?>
<d:propertyupdate xmlns:d="DAV:" xmlns:nc="http://nextcloud.org/ns">
	<d:set><d:prop>
		<d:lastmodified>${timestamp}</d:lastmodified>
		<nc:creation_time>${timestamp}</nc:creation_time>
	</d:prop></d:set>
</d:propertyupdate>`)
	const statuses = Array.from(doc.getElementsByTagNameNS(DAV_NS, 'status')).map((s) => s.textContent ?? '')
	if (statuses.length === 0 || statuses.some((s) => !/\s200\s/.test(`${s} `))) {
		throw new Error(`PROPPATCH ${url}: ${statuses.join(', ') || 'no status'}`)
	}
}

/**
 * Resets an item and, for a folder, everything below it. Children go first so the folder's own dates are the last
 * ones written. Returns the URLs that failed.
 */
async function resetTree(url: string, isFolder: boolean, timestamp: number): Promise<string[]> {
	const failed: string[] = []
	if (isFolder) {
		try {
			const children = await listChildren(url)
			const results = await Promise.all(children.map((child) => resetTree(child.url, child.isFolder, timestamp)))
			failed.push(...results.flat())
		} catch (error) {
			console.error('[resetdates] could not list', url, error)
			failed.push(url)
		}
	}
	try {
		await setDates(url, timestamp)
	} catch (error) {
		console.error('[resetdates]', error)
		failed.push(url)
	}
	return failed
}

async function resetNode(node: INode): Promise<boolean> {
	const timestamp = Math.floor(Date.now() / 1000)
	const failed = await resetTree(node.encodedSource, node.type === FileType.Folder, timestamp)
	if (failed.length > 0) {
		console.error(`[resetdates] ${failed.length} item(s) in ${node.path} could not be reset:`, failed)
	}
	// Show the new modification date in the list right away (the creation date is not a column)
	node.mtime = new Date(timestamp * 1000)
	emit('files:node:updated', node)
	return failed.length === 0
}

registerFileAction({
	id: ACTION_ID,
	displayName: () => 'Reset dates',
	title: ({ nodes }) => nodes.some((node) => node.type === FileType.Folder)
		? 'Set the creation and modification dates to now (folders: with everything in them)'
		: 'Set the creation and modification dates to now',
	iconSvgInline: () => ICON,
	// Only for the user's own files over WebDAV (not public shares, trash or versions) that they may change
	enabled: ({ nodes }) => nodes.length > 0 && nodes.every((node) => node.isDavResource
		&& node.root.startsWith('/files/')
		&& node.path !== '/'
		&& (node.permissions & Permission.UPDATE) !== 0),
	exec: async ({ nodes }) => resetNode(nodes[0]),
	execBatch: async ({ nodes }) => Promise.all(nodes.map(resetNode)),
	order: 60,
})
