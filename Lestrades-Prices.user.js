// ==UserScript==
// @name			Lestrade's Prices
// @namespace		https://lestrades.com
// @version			1.24
// @description 	Integrates GG.Deals prices on Lestrades.com with caching, rate limiting and one-click price lookups. Also helps with Steam library/wishlist data retrieval!
// @match			https://lestrades.com/*
// @match			https://gg.deals/*
// @connect			gg.deals
// @connect			store.steampowered.com
// @grant			GM_xmlhttpRequest
// @grant			GM_setValue
// @grant			GM_getValue
// @grant			GM_deleteValue
// @grant			GM_addValueChangeListener
// @grant			GM_removeValueChangeListener
// @grant			GM_openInTab
// @grant			GM_registerMenuCommand
// @grant			GM_addStyle
// @run-at			document-end
// @homepageURL		https://github.com/Nao/Lestrades-Prices/
// @supportURL		https://lestrades.com/general/358/script-help-retrieve-gg-deals-prices/
// @downloadURL		https://github.com/Nao/Lestrades-Prices/raw/refs/heads/main/Lestrades-Prices.user.js
// @updateURL		https://github.com/Nao/Lestrades-Prices/raw/refs/heads/main/Lestrades-Prices.user.js
// ==/UserScript==

// Original authors: MrAwesomeFalcon and Nao

(function() {
	'use strict';

	// CONFIG
	const AUTO_CHECK_COUNT = 0; // number of prices to automatically check every page load. CAREFUL this will almost certainly rate limit you immediately.
	const CACHE_DURATION = 7 * 24 * 60 * 60 * 1000; // one week
	const SHOW_CACHED_IMMEDIATELY = true; // load items from the cache
	const ITEMS_PER_PAGE = 50; // items per page in the cache view
	const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
	const GAME_NAME_WIDTH = 70; // width of game names for making cache view look nicer
	const ICON_URL = 'R0lGODlhEAAQALMAAAAQGACU3hBS/2tze3N7e4R71pScnL3GxsZznNbe3t7e3u8YMe/v7////////wCS2yH5BAEAAA8ALAAAAAAQABAAAARM8MlJq704W8ApBxUwKAP4iKR5Kg2jgADrmkDTGF3N4N3ZHBzeL5gb1hoLBPBYOuIMjYLgBoC+TglbI8Fh2bgTVEkiVpF7Z7NmzW4/IgA7';
	const PRICE_NOLD = 'No LD';
	const PRICE_EMPTY = 'Empty';
	const PRICE_ERROR = 'Error';
	const PRICE_TIMEOUT = 'Timeout';

	// --------------------------------------------------------
	// GG.deals background tab worker (Fallback for 403 errors)
	// --------------------------------------------------------
	if (location.hostname === 'gg.deals') {
		if (location.hash.startsWith('#lt_fetch=')) {
			const params = new URLSearchParams(location.hash.slice(1));
			const reqKey = params.get('lt_fetch');
			const drm = params.get('drm') || 'steam';

			const runTabExtraction = async () => {
				// If Cloudflare's challenge is still running, do NOT report 403 yet!
				// Wait silently—Cloudflare will reload the page with the same #hash once solved.
				if (document.title.includes('Just a moment') || document.querySelector('#challenge-running, #challenge-form')) {
					return;
				}

				try {
					const html = document.documentElement.outerHTML;
					const price = await getPricesFromDOM(document, drm, html, location.href.split('#')[0], true);
					const nameElem = document.querySelector('a[itemprop="item"].active span[itemprop="name"]');
					const gameTitle = nameElem ? nameElem.textContent.trim() : '';
					const shortUrl = location.href.split('#')[0].replace(/.*gg\.deals\/(us\/|steam\/)*/g, '').replace(/\/$/, '');

					GM_setValue(reqKey, {
						status: 200,
						price,
						gameTitle,
						shortUrl,
						ts: Date.now()
					});
				} catch (err) {
					GM_setValue(reqKey, { status: 500, ts: Date.now() });
				}
			};

			if (document.readyState === 'complete')
				runTabExtraction();
			else
				window.addEventListener('load', runTabExtraction);
		}
		return;
	}

	// REQUEST QUEUE TO LIMIT RATE (10 requests/minute as requested by gg.deals => 1 request/6 seconds)
	const REQUEST_INTERVAL_MS = 6000;
	let requestQueue = [];
	setTimeout(execRequest, 1000); // Do it a first time once we have a chance to fill in that queue.

	GM_addStyle(`
		.ggdeals-price-container {
			display: inline-block !important;
			position: relative;
			margin: 0 0 0 3px;
			top: 3px;
		}
		.ggdeals-price-container * {
			line-height: 1 !important;
		}
		.ggdeals-price-container small {
			position: relative;
			top: -3px;
		}`);

	let cachedPrices = GM_getValue('cachedPrices', {});
	if (typeof cachedPrices !== 'object' || cachedPrices === null) {
		cachedPrices = {};
	}

	pruneOldEntries();

	GM_registerMenuCommand('View Cached Prices', viewCachedPrices);
	GM_registerMenuCommand('Clear Cached Prices', clearCachedPrices);
	GM_registerMenuCommand('Soft load (only missing)', softLoad);
	GM_registerMenuCommand('Hard load (refresh all)', hardLoad);

	let appItems = [];
	let freshApps = [];

	window.addEventListener('load', init);

	function init() {
		// 1) Normal /game/ links scanning
		scanLestrades();

		// 2) Auto-load if desired
		maybeAutoLoadFresh();
	}

	let useTabFallback = false;

	function execRequest() {
		if (requestQueue.length) {
			const job = requestQueue.shift();
			if (typeof job === 'function')
				job();
			else
				GM_xmlhttpRequest(job);
		}
		setTimeout(execRequest, REQUEST_INTERVAL_MS + Math.floor(Math.random() * 300));
	}

	function queueGMRequest(req) { requestQueue.push(req); }

	function link_me(btnId, link, text) {
		const btn = document.getElementById(btnId + '_after');
		if (btn) btn.innerHTML = ' (<a href="' + link + '" target="_blank" style="text-decoration:none;">' + ((text + '').indexOf('|') >= 0 ? (text.split('|')[0] + ' ' + text.split('|')[1] / 100) : text) + '</a>)';
	}

	// -----------------------------------------
	// 1) Scanning for app IDs across Lestrade's
	// -----------------------------------------
	function scanLestrades() {
		if (document.URL.match(/\/(library|wishlist|blacklist)\b/g))
		{
			const syncButton = document.getElementById('steamsync');
			const syncScript = document.createElement('button');
			syncButton.after(syncScript);
			syncScript.textContent = 'Sync with script';
			syncScript.addEventListener('click', (e) => {
				GM_xmlhttpRequest({
					method: 'GET',
					url: 'https://store.steampowered.com/dynamicstore/userdata/',
					onload: (response) => {
						const bulks = document.querySelector('textarea[name=bulks]');
						bulks.value = response.responseText;
						bulks.nextElementSibling.click();
					}
				});
			});
		}

		if ((document.URL.match(/\/(matches|library|blacklist)\b/g)) && !document.URL.match(/[?&;]gg/g)) return;
		const gameLinks = document.querySelectorAll('a[data-appid], a[data-subid], a[data-ggu]');
		if (gameLinks.length > 200 && !document.URL.match(/[?&;]gg/g)) return;
		gameLinks.forEach(async (link) => {
			if (link.id == 'gg-priority') return; // We're doing this silently below.
			const gameName = link.innerText || document.title;
			const btnId = `ggdeals_btn_${Math.random().toString(36).substr(2,9)}`;
			const ggu = link.getAttribute('data-ggu') || '';
			let appId = link.getAttribute('data-appid') ? 'app/' + link.getAttribute('data-appid') : (link.getAttribute('data-subid') ? 'sub/' + link.getAttribute('data-subid') : (ggu.includes('/') ? ggu : 'game/' + ggu));
				appId += link.getAttribute('data-store') ? '|' + link.getAttribute('data-store') : '';
			link.removeAttribute('data-appid');
			link.removeAttribute('data-subid');
			link.removeAttribute('data-ggu');

			const container = document.createElement('span');
			container.classList.add('ggdeals-price-container');
			container.innerHTML = `
				<a id="${btnId}" class="gg-btn">
					<img src="data:image/gif;base64,${ICON_URL}" title="GG.Deals: Click to load/update price info!">
				</a>
				<small id="${btnId}_after"></small>`;
			link.insertAdjacentElement('afterend', container);

			appItems.push({ appId, btnId, gameName });

			// Always refetch on click
			const btnElem = document.getElementById(btnId);
			btnElem.addEventListener('click', async () => {
				(window.unsafeWindow || unsafeWindow || window)._ignor_clic = true;
				await fetchItemPrice(appId, btnId, gameName);
			});

			// Show cached if fresh or mark as needed
			const cached = cachedPrices[appId];
			if (SHOW_CACHED_IMMEDIATELY && cached && isCacheFresh(cached.timestamp)) {
				link_me(btnId, gg_URL(appId), cached.price);
			} else if (!cached) {
				freshApps.push({ btnId, appId: appId });
			} else if (!isCacheFresh(cached.timestamp)) {
				freshApps.push({ btnId, appId: appId });
			}
		});

		// Auto-fetch the single priority entry on any page -- but only after 5 seconds, to avoid overloading the server.
		// Note that the website only asks for Steam apps (and not packages), to save time and sanity.
		if (document.querySelector('#gg-priority')) {
			setTimeout(() => {
				const ggu = document.querySelector('#gg-priority').getAttribute('data-ggu');
				fetchItemPrice(ggu ? (ggu.includes('/') ? ggu : 'game/' + ggu) : 'app/' + document.querySelector('#gg-priority').getAttribute('data-appid'));
			}, 5000);
		}
	}

	// ------------------
	// 2) Auto-load logic
	// ------------------
	function maybeAutoLoadFresh() {
		// Autoload fresh items
		if (AUTO_CHECK_COUNT > 0 && freshApps.length > 0) {
			const limit = Math.min(AUTO_CHECK_COUNT, freshApps.length);
			for (let i = 0; i < limit; i++) {
				setTimeout(() => {
					const elem = document.getElementById(freshApps[i].btnId);
					if (elem) elem.click();
				}, 500 * i);
			}
		}
	}

	// -----------------------------------------------
	// Menu commands: cache view, soft/hard load, etc.
	// -----------------------------------------------
	function viewCachedPrices() {
		const now = Date.now();
		const allEntries = Object.entries(cachedPrices).map(([key, data]) => {
			return {
				gameName: data.name || key,
				price: data.price,
				ageStr: formatAge(now - data.timestamp),
				url: gg_URL(data.appid),
				appid: data.appid || key
			};
		});

		// Sort by gameName alphabetically
		allEntries.sort((a, b) => a.gameName.localeCompare(b.gameName));
		showPagedPopup(allEntries);
	}

	function showPagedPopup(allEntries) {
		let currentPage = 0;
		let filteredEntries = [...allEntries];
		const totalPages = () => Math.ceil(filteredEntries.length / ITEMS_PER_PAGE);

		const overlay = document.createElement('div');
		overlay.style = `
			position: fixed; top:0; left:0; width:100%; height:100%;
			background-color: rgba(0,0,0,0.7); z-index:999999; display:flex;
			align-items:center; justify-content:center;
		`;

		const popup = document.createElement('div');
		popup.style = `
			background:#333; color:#fff; padding:20px; border-radius:8px; width:80%;
			max-height:80%; overflow-y:auto; box-sizing:border-box; position:relative;
			font-family: monospace;
		`;

		const closeXButton = document.createElement('button');
		closeXButton.textContent = '✖';
		closeXButton.style = `
			position:absolute; top:10px; right:10px; background:transparent; color:#fff;
			border:none; font-size:20px; cursor:pointer;
		`;
		closeXButton.addEventListener('click', () => document.body.removeChild(overlay));
		popup.appendChild(closeXButton);

		const h1 = document.createElement('h1');
		h1.textContent = `Cached Prices (${filteredEntries.length} cached items)`;
		h1.style.marginTop = '0';
		h1.style.paddingRight = '30px';
		popup.appendChild(h1);

		// Search bar
		const searchDiv = document.createElement('div');
		searchDiv.style.marginBottom = '10px';
		const searchInput = document.createElement('input');
		searchInput.type = 'text';
		searchInput.placeholder = 'Search game name or appid...';
		searchInput.style.marginRight = '5px';

		const searchButton = document.createElement('button');
		searchButton.textContent = 'Search';
		searchButton.style.marginRight = '5px';

		const clearButton = document.createElement('button');
		clearButton.textContent = 'Reset';

		searchButton.addEventListener('click', () => {
			const query = searchInput.value.trim().toLowerCase();
			if (query) {
				filteredEntries = allEntries.filter(e => e.gameName.toLowerCase().includes(query) || (e.appid && e.appid.toString().includes(query))
				);
			} else {
				filteredEntries = [...allEntries];
			}
			currentPage = 0;
			renderPage();
			h1.textContent = `Cached Prices (${filteredEntries.length} cached items)`;
		});

		clearButton.addEventListener('click', () => {
			searchInput.value = '';
			filteredEntries = [...allEntries];
			currentPage = 0;
			renderPage();
			h1.textContent = `Cached Prices (${filteredEntries.length} cached items)`;
		});

		searchDiv.appendChild(searchInput);
		searchDiv.appendChild(searchButton);
		searchDiv.appendChild(clearButton);
		popup.appendChild(searchDiv);

		const resultsDiv = document.createElement('div');
		popup.appendChild(resultsDiv);

		const paginationDiv = document.createElement('div');
		paginationDiv.style.marginTop = '10px';

		const prevButton = document.createElement('button');
		prevButton.textContent = 'Previous';
		prevButton.style.marginRight = '5px';

		const nextButton = document.createElement('button');
		nextButton.textContent = 'Next';

		prevButton.addEventListener('click', () => {
			if (currentPage > 0) {
				currentPage--;
				renderPage();
			}
		});
		nextButton.addEventListener('click', () => {
			if (currentPage < totalPages() - 1) {
				currentPage++;
				renderPage();
			}
		});

		paginationDiv.appendChild(prevButton);
		paginationDiv.appendChild(nextButton);
		popup.appendChild(paginationDiv);

		const closeButton = document.createElement('button');
		closeButton.textContent = 'Close';
		closeButton.style = `
			margin-top:10px; background:#555; color:#fff; border:none;
			padding:5px 10px; cursor:pointer;
		`;
		closeButton.addEventListener('click', () => {
			document.body.removeChild(overlay);
		});
		popup.appendChild(closeButton);

		overlay.appendChild(popup);
		document.body.appendChild(overlay);

		function renderPage() {
			resultsDiv.innerHTML = '';
			const start = currentPage * ITEMS_PER_PAGE;
			const end = start + ITEMS_PER_PAGE;
			const pageItems = filteredEntries.slice(start, end);
			if (!pageItems.length) {
				resultsDiv.innerHTML = 'No results.';
				return;
			}

			const lines = pageItems.map(e => formatLine(e.gameName, e.price, e.ageStr, e.url, e.appid));
			resultsDiv.innerHTML = `<pre>${lines.join('\n')}</pre>`;
		}

		renderPage();
	}

	function formatLine(gameName, price, ageStr, url, appid) {
		let fullName = padRight(gameName, GAME_NAME_WIDTH);
		// Reserve space for AppID block: 9 chars "[1230530]" or "[	   ]"
		fullName += appid ? ` [${appid}]` : ` [	   ]`;

		return `${fullName} ${price} (Age: ${ageStr}) <a href="${url}" target="_blank">GG Deals</a>`;
	}

	function padRight(str, length) {
		return (str.length < length) ? str + ' '.repeat(length - str.length) : str;
	}

	function clearCachedPrices() {
		if (confirm('Are you sure you want to clear the price cache?')) {
			cachedPrices = {};
			GM_setValue('cachedPrices', cachedPrices);
			alert('Price cache cleared.');
		}
	}

	function softLoad() {
		appItems.forEach(item => {
			const { appId, btnId } = item;
			const cached = cachedPrices[appId];
			if (!SHOW_CACHED_IMMEDIATELY || !cached || !isCacheFresh(cached.timestamp) || [PRICE_ERROR, PRICE_TIMEOUT, PRICE_EMPTY, PRICE_NOLD].includes(cached.price)) {
				const elem = document.getElementById(btnId);
				if (elem) elem.click();
			}
		});
	}

	function hardLoad() {
		appItems.forEach(async item => {
			const { appId, btnId, gameName } = item;
			await fetchItemPrice(appId, btnId, gameName);
		});
	}

	// ----------------
	// Storing in cache
	// ----------------
	function storeInCache(appId, priceInfo, gameTitle, btnId, gameURL) {
		cachedPrices[appId] = {
			price: priceInfo,
			name: gameTitle || appId,
			appid: appId,
			timestamp: Date.now()
		};
		GM_setValue('cachedPrices', cachedPrices);
		if (document.querySelector('#wedge'))
		{
			GM_xmlhttpRequest({
				method: 'POST',
				url: 'https://lestrades.com/?action=ajax;sa=gg',
				data: 'gg=' + encodeURI(priceInfo) + (appId.includes(gameURL) ? '' : '&url=' + encodeURI(gameURL)) + '&app=' + encodeURI(appId) + '&' + (window.unsafeWindow || unsafeWindow || window).we_sessvar + '=' + (window.unsafeWindow || unsafeWindow || window).we_sessid,
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
			});
		}
		if (btnId) link_me(btnId, gg_URL(appId), priceInfo);
	}

	async function GM_fetch_html(request, native_fetch = false) {
		if (native_fetch) {
			const res = await fetch(request.url, {
				method: 'POST',
				headers: {
					'X-Requested-With': 'XMLHttpRequest',
					'Content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
					'X-CSRF-Token': request.csrf
				},
				body: `gg_csrf=${encodeURIComponent(request.csrf)}`
			});
			if (res.status !== 200) throw `Invalid status: ${res.status}`;
			const text = await res.text();
			return new DOMParser().parseFromString(text || '', 'text/html');
		}

		const response = await new Promise((resolve, reject) => {
			GM_xmlhttpRequest({
				method: 'POST',
				headers: {
					'X-Requested-With': 'XMLHttpRequest',
					'Content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
					'X-CSRF-Token': request.csrf,
					'Referer': request.referer,
					'Origin': 'https://gg.deals'
				},
				url: request.url,
				data: `gg_csrf=${encodeURIComponent(request.csrf)}`,
				onload: resolve,
				onerror: reject,
				cookiePartition: { topLevelSite: 'https://gg.deals' }
			});
		});
		if (response.status !== 200) throw `Invalid status: ${response.status}`;
		return new DOMParser().parseFromString(response.responseText || '', 'text/html');
	}

	async function getPricesFromChunk(url, drm, csrf, referer, native_fetch = false) {
		const doc = await GM_fetch_html({
			url: `https://gg.deals${url}`,
			csrf: csrf,
			referer: referer
		}, native_fetch);
		return doc.querySelectorAll(`.similar-deals-container:has(svg.svg-drm-${drm}) :is(.price-inner, .price-text, .price)`);
	}

	// Get currency + lowest price among all official & keyshop entries with a Steam DRM.
	async function getPricesFromDOM(doc, drm, txt, referer, native_fetch = false) {
		drm = drm || 'steam';
		const currency = txt.match('"priceCurrency":"([^"]+)"');
		if (!currency) return PRICE_NOLD; // Likely no prices available!
		let csrf = doc.querySelector('[name="csrf-token"]')?.getAttribute('content'), purl = '';
		let p1 = doc.querySelectorAll(`#official-stores .similar-deals-container:has(svg.svg-drm-${drm}) :is(.price-inner, .price-text, .price)`);
		let p2 = doc.querySelectorAll(`#keyshops .similar-deals-container:has(svg.svg-drm-${drm}) :is(.price-inner, .price-text, .price)`);
		try {
			if (csrf && !p1.length && doc.querySelector('#official-stores') && (purl = doc.querySelector('#official-stores button.btn-show-more')?.getAttribute('data-url')))
				p1 = await getPricesFromChunk(purl, drm, csrf, referer, native_fetch);
			if (csrf && !p2.length && doc.querySelector('#keyshops') && (purl = doc.querySelector('#keyshops button.btn-show-more')?.getAttribute('data-url')))
				p2 = await getPricesFromChunk(purl, drm, csrf, referer, native_fetch);
		}
		catch (e) {
			console.error(e, purl);
		}
		// GG prices always have 2 decimal digits, so just remove all non-digit chars, giving us a price in cents, and keep the smallest result!
		const price = Math.min(...Array.from(Array.from(p1).concat(Array.from(p2))).map(el => el.textContent.replace(/[^\d]/g, '')));
		if (/\d+/.test(price)) return (currency[1] || 'LTS') + '|' + price;
		return PRICE_EMPTY;
	}

	// ------------------------------
	// Background Tab Fallback Helper
	// ------------------------------
	function fetchViaBackgroundTab(appId, btnId, gameName) {
		const drm = appId.split('|')[1] || 'steam';
		const reqKey = `gg_tab_req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const targetUrl = `${gg_URL(appId)}#lt_fetch=${encodeURIComponent(reqKey)}&drm=${encodeURIComponent(drm)}`;

		let tab = null;
		let listenerId = null;

		const cleanup = () => {
			if (listenerId !== null) {
				GM_removeValueChangeListener(listenerId);
				listenerId = null;
			}
			GM_deleteValue(reqKey);
			if (tab && typeof tab.close === 'function') {
				try { tab.close(); } catch (e) {}
			}
		};

		const timeoutTimer = setTimeout(() => {
			cleanup();
			storeInCache(appId, PRICE_TIMEOUT, gameName, btnId, '');
		}, 25000);

		listenerId = GM_addValueChangeListener(reqKey, (name, oldVal, newVal) => {
			if (!newVal) return;
			clearTimeout(timeoutTimer);
			cleanup();

			if (newVal.status === 200) {
				storeInCache(appId, newVal.price, newVal.gameTitle || gameName, btnId, newVal.shortUrl || '');
			} else {
				storeInCache(appId, newVal.status || PRICE_ERROR, gameName, btnId, '');
			}
		});

		tab = GM_openInTab(targetUrl, { active: false, insert: true, setParent: true });
	}

	// -----------
	// Fetch logic
	// -----------
	async function fetchItemPrice(appId, btnId, gameName) {
		const my_short_url = (r) => (r.finalUrl || '').replace(/.*gg\.deals\/(us\/|steam\/)*/g, '').replace(/\/$/, '');

		if (useTabFallback) {
			queueGMRequest(() => fetchViaBackgroundTab(appId, btnId, gameName));
			return;
		}

		queueGMRequest({
			method: 'GET',
			url: gg_URL(appId),
			onload: async (response) => {
				if (response.status === 403) {
					useTabFallback = true;
					fetchViaBackgroundTab(appId, btnId, gameName);
					return;
				}

				let price, gameTitle;
				if (response.status >= 400) price = response.status;
				else {
					const parser = new DOMParser();
					const doc = parser.parseFromString(response.responseText, 'text/html');
					price = await getPricesFromDOM(doc, appId.split('|')[1] || 'steam', response.responseText, response.finalUrl || gg_URL(appId));
					let nameElem = doc.querySelector('a[itemprop="item"].active span[itemprop="name"]');
					gameTitle = nameElem ? nameElem.textContent.trim() : gameName;
				}

				storeInCache(appId, price, gameTitle, btnId, my_short_url(response));
			},
			onerror: (response) => storeInCache(appId, PRICE_ERROR, gameName, btnId, my_short_url(response)),
			ontimeout: (response) => storeInCache(appId, PRICE_TIMEOUT, gameName, btnId, my_short_url(response)),
			cookiePartition: { topLevelSite: 'https://gg.deals' }
		});
	}

	async function fetchItemPrice(appId, btnId, gameName) {
		const my_short_url = (r) => (r.finalUrl || '').replace(/.*gg\.deals\/(us\/|steam\/)*/g, '').replace(/\/$/, '');

		queueGMRequest({
			method: 'GET',
			url: gg_URL(appId),
			onload: async (response) => {
				if (response.status === 403) {
					fetchViaBackgroundTab(appId, btnId, gameName);
					return;
				}

				let price, gameTitle;
				if (response.status >= 400) price = response.status;
				else {
					const parser = new DOMParser();
					const doc = parser.parseFromString(response.responseText, 'text/html');
					price = await getPricesFromDOM(doc, appId.split('|')[1] || 'steam', response.responseText, response.finalUrl || gg_URL(appId));
					let nameElem = doc.querySelector('a[itemprop="item"].active span[itemprop="name"]');
					gameTitle = nameElem ? nameElem.textContent.trim() : gameName;
				}

				storeInCache(appId, price, gameTitle, btnId, my_short_url(response));
			},
			onerror: (response) => storeInCache(appId, PRICE_ERROR, gameName, btnId, my_short_url(response)),
			ontimeout: (response) => storeInCache(appId, PRICE_TIMEOUT, gameName, btnId, my_short_url(response)),
			cookiePartition: { topLevelSite: 'https://gg.deals' }
		});
	}

	// -------------------------------------------------------------------------
	// URL helper
	// -------------------------------------------------------------------------
	function gg_URL(appId) {
		const url = appId.split('|')[0];
		if (url.match(/^(app|sub)\/\d+$/g)) return `https://gg.deals/us/steam/${url}/`;
		return `https://gg.deals/us/${url}/`;
	}

	// -------------------------------------------------------------------------
	// Freshness / pruning
	// -------------------------------------------------------------------------
	function isCacheFresh(timestamp) {
		return (Date.now() - timestamp) < CACHE_DURATION;
	}

	function pruneOldEntries() {
		const now = Date.now();
		let changed = false;
		for (const [key, data] of Object.entries(cachedPrices)) {
			if ((now - data.timestamp) > MONTH_MS) {
				delete cachedPrices[key];
				changed = true;
			}
		}
		if (changed) {
			GM_setValue('cachedPrices', cachedPrices);
		}
	}

	function formatAge(ms) {
		const ageInDays = ms / (1000*60*60*24);
		const ageInHours = ageInDays * 24;
		const ageInMinutes = ageInHours * 60;

		if (ageInHours < 1) {
			return `${ageInMinutes.toFixed(2)} minutes`;
		} else if (ageInHours < 24) {
			return `${ageInHours.toFixed(2)} hours`;
		}
		return `${ageInDays.toFixed(2)} days`;
	}
})();
