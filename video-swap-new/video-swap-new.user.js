// ==UserScript==
// @name         TwitchAdSolutions (video-swap-new)
// @namespace    https://github.com/pixeltris/TwitchAdSolutions
// @version      1.61
// @updateURL    https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/video-swap-new/video-swap-new.user.js
// @downloadURL  https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/video-swap-new/video-swap-new.user.js
// @description  Multiple solutions for blocking Twitch ads (video-swap-new)
// @author       pixeltris
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==
(function() {
    'use strict';
    const ourTwitchAdSolutionsVersion = 28;// Used to prevent conflicts with outdated versions of the scripts
    if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
        console.log("skipping video-swap-new as there's another script active. ourVersion:" + ourTwitchAdSolutionsVersion + " activeVersion:" + window.twitchAdSolutionsVersion);
        return;
    }
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    function declareOptions(scope) {
        // Options / globals
        // Tried in order during an ad; the first one without ads is used. A '-IOS', '-ANDROID', '-PS4' or '-WEB'
        // suffix requests that player type on that platform. Embed is last because Twitch often refuses it on twitch.tv.
        scope.OPT_BACKUP_PLAYER_TYPES = [ 'site', 'site-IOS', 'popout', 'autoplay', 'picture-by-picture', 'embed' ];
        scope.OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE = 'popout';
        scope.OPT_BACKUP_TOKENS_SIGNED_OUT = true;// Request backup streams as a signed-out viewer. Signed-in backup streams usually carry the same ad break as the main stream
        scope.OPT_BACKUP_REQUEST_TIMEOUT = 8000;// Give up on a backup stream request after this many milliseconds
        scope.SignedOutDeviceID = null;
        scope.AD_SIGNIFIER = 'stitched-ad';
        scope.LIVE_SIGNIFIER = ',live';
        scope.CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        // These are only really for Worker scope...
        scope.StreamInfos = Object.create(null);
        scope.StreamInfosByUrl = Object.create(null);
        scope.StreamInfoOrder = new Set();
        // Need this in both scopes. Window scope needs to update this to worker scope.
        scope.gql_device_id = null;
        scope.ClientIntegrityHeader = null;
        scope.AuthorizationHeader = undefined;
        scope.SimulatedAdsDepth = 0;
        scope.V2API = false;
        scope.IsAdStrippingEnabled = true;
        scope.AdSegmentCache = new Map();
        scope.AllSegmentsAreAdSegments = false;
    }
    let twitchPlayerAndState = null;
    let localStorageHookFailed = false;
    const twitchWorkers = new Set();
    const disposeWorkerUrls = new WeakMap();
    const workerStringConflicts = [
        'twitch',
        'isVariantA'// TwitchNoSub
    ];
    const workerStringAllow = [];
    const workerStringReinsert = [
        'isVariantA',// TwitchNoSub (prior to (0.9))
        'besuper/',// TwitchNoSub (0.9)
        '${patch_url}'// TwitchNoSub (0.9.1)
    ];
    function getCleanWorker(worker) {
        let root = null;
        let parent = null;
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringConflicts.some((x) => workerString.includes(x)) && !workerStringAllow.some((x) => workerString.includes(x))) {
                if (parent !== null) {
                    Object.setPrototypeOf(parent, Object.getPrototypeOf(proto));
                }
            } else {
                if (root === null) {
                    root = proto;
                }
                parent = proto;
            }
            proto = Object.getPrototypeOf(proto);
        }
        return root;
    }
    function getWorkersForReinsert(worker) {
        const result = [];
        let proto = worker;
        while (proto) {
            const workerString = proto.toString();
            if (workerStringReinsert.some((x) => workerString.includes(x))) {
                result.push(proto);
            }
            proto = Object.getPrototypeOf(proto);
        }
        return result;
    }
    function reinsertWorkers(worker, reinsert) {
        let parent = worker;
        for (let i = 0; i < reinsert.length; i++) {
            Object.setPrototypeOf(reinsert[i], parent);
            parent = reinsert[i];
        }
        return parent;
    }
    function isValidWorker(worker) {
        const workerString = worker.toString();
        return !workerStringConflicts.some((x) => workerString.includes(x))
            || workerStringAllow.some((x) => workerString.includes(x))
            || workerStringReinsert.some((x) => workerString.includes(x));
    }
    function hookWindowWorker() {
        const reinsert = getWorkersForReinsert(window.Worker);
        const newWorker = class Worker extends getCleanWorker(window.Worker) {
            constructor(twitchBlobUrl, options) {
                let isTwitchWorker = false;
                try {
                    isTwitchWorker = new URL(twitchBlobUrl).origin.endsWith('.twitch.tv');
                } catch {}
                if (!isTwitchWorker) {
                    super(twitchBlobUrl, options);
                    return;
                }
                const newBlobStr = `
                    const pendingFetchRequests = new Map();
                    ${stripAdSegments.toString()}
                    ${processM3U8.toString()}
                    ${forgetStreamInfo.toString()}
                    ${retainStreamInfo.toString()}
                    ${clearBackupVariants.toString()}
                    ${hookWorkerFetch.toString()}
                    ${playlistResponse.toString()}
                    ${isVariantAvailable.toString()}
                    ${absolutePlaylist.toString()}
                    ${resolvePlaylistUri.toString()}
                    ${segmentUrlAfter.toString()}
                    ${fetchBackup.toString()}
                    ${parseBackupCandidate.toString()}
                    ${declareOptions.toString()}
                    ${getAccessToken.toString()}
                    ${gqlRequest.toString()}
                    ${randomDeviceId.toString()}
                    ${parseAttributes.toString()}
                    ${setStreamInfoUrls.toString()}
                    ${onFoundAd.toString()}
                    ${getWasmWorkerJs.toString()}
                    ${getServerTimeFromM3u8.toString()}
                    ${replaceServerTimeInM3u8.toString()}
                    ${getStreamUrlForResolution.toString()}
                    ${updateAdblockBannerForStream.toString()}
                    const workerString = getWasmWorkerJs(${JSON.stringify(twitchBlobUrl)});
                    declareOptions(self);
                    gql_device_id = ${JSON.stringify(gql_device_id || null)};
                    AuthorizationHeader = ${JSON.stringify(AuthorizationHeader || undefined)};
                    ClientIntegrityHeader = ${JSON.stringify(ClientIntegrityHeader || null)};
                    self.addEventListener('message', function(e) {
                        if (e.data.key == 'UboUpdateDeviceId') {
                            gql_device_id = e.data.value;
                        } else if (e.data.key == 'UpdateClientIntegrityHeader') {
                            ClientIntegrityHeader = e.data.value;
                        } else if (e.data.key == 'UpdateAuthorizationHeader') {
                            AuthorizationHeader = e.data.value;
                        } else if (e.data.key == 'FetchResponse') {
                            const responseData = e.data.value;
                            if (pendingFetchRequests.has(responseData.id)) {
                                const { resolve, reject, timeout } = pendingFetchRequests.get(responseData.id);
                                pendingFetchRequests.delete(responseData.id);
                                clearTimeout(timeout);
                                if (responseData.error) {
                                    reject(new Error(responseData.error));
                                } else {
                                    // Create a Response object from the response data
                                    try {
                                        const emptyBody = responseData.status === 204 || responseData.status === 205 || responseData.status === 304;
                                        const response = new Response(emptyBody ? null : responseData.body, {
                                            status: responseData.status,
                                            statusText: responseData.statusText,
                                            headers: responseData.headers
                                        });
                                        resolve(response);
                                    } catch (error) {
                                        reject(error);
                                    }
                                }
                            }
                        } else if (e.data.key == 'SimulateAds') {
                            SimulatedAdsDepth = e.data.value;
                            console.log('SimulatedAdsDepth: ' + SimulatedAdsDepth);
                        } else if (e.data.key == 'AllSegmentsAreAdSegments') {
                            AllSegmentsAreAdSegments = !AllSegmentsAreAdSegments;
                            console.log('AllSegmentsAreAdSegments: ' + AllSegmentsAreAdSegments);
                        }
                    });
                    hookWorkerFetch();
                    eval(workerString);
                `
                const workerUrl = URL.createObjectURL(new Blob([newBlobStr]));
                try {
                    super(workerUrl, options);
                } catch (error) {
                    URL.revokeObjectURL(workerUrl);
                    throw error;
                }
                // A native or wrapped worker may still be starting when its constructor returns.
                const releaseWorkerUrl = () => {
                    disposeWorkerUrls.delete(this);
                    this.removeEventListener('message', releaseWorkerUrl);
                    this.removeEventListener('error', releaseWorkerUrl);
                    URL.revokeObjectURL(workerUrl);
                };
                disposeWorkerUrls.set(this, releaseWorkerUrl);
                this.addEventListener('message', releaseWorkerUrl);
                this.addEventListener('error', releaseWorkerUrl);
                twitchWorkers.add(this);
                this.addEventListener('message', (e) => {
                    if (e.data.key == 'UboUpdateAdBanner') {
                        updateAdblockBanner(e.data);
                    } else if (e.data.key == 'UboReloadPlayer') {
                        reloadTwitchPlayer(false);
                    } else if (e.data.key == 'UboPauseResumePlayer') {
                        reloadTwitchPlayer(true);
                    }
                });
                this.addEventListener('message', async event => {
                    if (event.data.key == 'FetchRequest') {
                        const fetchRequest = event.data.value;
                        const responseData = await handleWorkerFetchRequest(fetchRequest);
                        this.postMessage({
                            key: 'FetchResponse',
                            value: responseData
                        });
                    }
                });
            }

            terminate() {
                disposeWorkerUrls.get(this)?.();
                twitchWorkers.delete(this);
                return super.terminate();
            }
        };
        let workerInstance = reinsertWorkers(newWorker, reinsert);
        Object.defineProperty(window, 'Worker', {
            get: function() {
                return workerInstance;
            },
            set: function(value) {
                if (isValidWorker(value)) {
                    workerInstance = value;
                } else {
                    console.log('Attempt to set twitch worker denied');
                }
            }
        });
    }
    function getWasmWorkerJs(twitchBlobUrl) {
        const req = new XMLHttpRequest();
        req.open('GET', twitchBlobUrl, false);
        req.overrideMimeType("text/javascript");
        req.send();
        return req.responseText;
    }
    function setStreamInfoUrls(streamInfo, encodingsM3u8, baseUrl, isBackup = false) {
        const lines = encodingsM3u8.replaceAll('\r', '').split('\n');
        const variants = [];
        for (let i = 0; i < lines.length - 1; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
            const url = resolvePlaylistUri(lines[i + 1], baseUrl);
            if (!url) continue;
            const attributes = parseAttributes(lines[i].slice(lines[i].indexOf(':') + 1));
            variants.push([url, attributes]);
        }
        if (isBackup && StreamInfos[streamInfo.ChannelName] !== streamInfo) return;
        if (isBackup) clearBackupVariants(streamInfo);
        for (const [url, attributes] of variants) {
            if (isBackup) streamInfo.BackupVariantUrls.add(url);
            else {
                streamInfo.FirstVariantUrl ??= url;
                streamInfo.VariantUrls.add(url);
            }
            StreamInfosByUrl[url] = streamInfo;
            if (attributes.RESOLUTION) {
                streamInfo.Urls.set(url, {Resolution: attributes.RESOLUTION, FrameRate: attributes['FRAME-RATE'], Url: url});
            }
        }
    }
    function updateAdblockBannerForStream(streamInfo) {
        const isShowingAd = !!streamInfo.BackupEncodings || streamInfo.IsStrippingAdSegments;
        if (!isShowingAd && (streamInfo.IsStrippingAdSegments || streamInfo.NumStrippedAdSegments > 0)) {
            streamInfo.IsStrippingAdSegments = false;
            streamInfo.NumStrippedAdSegments = 0;
        }
        postMessage({
            key: 'UboUpdateAdBanner',
            isMidroll: streamInfo.IsMidroll,
            hasAds: isShowingAd,
            isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
            numStrippedAdSegments: streamInfo.NumStrippedAdSegments
        });
    }
    async function onFoundAd(streamInfo, textStr, reloadPlayer, realFetch, url, resolutionInfo) {
        let result = textStr;
        streamInfo.IsMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
        const playerTypes = OPT_BACKUP_PLAYER_TYPES;
        if (streamInfo.BackupEncodingsStatus.size >= playerTypes.length) {
            if (Date.now() - streamInfo.LastBackupAttempt < 5000) return textStr;
            streamInfo.BackupEncodingsStatus.clear();
        }
        streamInfo.LastBackupAttempt = Date.now();
        if (streamInfo.BackupEncodings && !streamInfo.BackupEncodings.includes(url)) {
            const streamM3u8Url = getStreamUrlForResolution(streamInfo.BackupEncodings, resolutionInfo);
            const streamM3u8Response = streamM3u8Url ? await fetchBackup(realFetch, streamM3u8Url) : null;
            if (streamM3u8Response?.status === 200) {
                return absolutePlaylist(await streamM3u8Response.text(), streamM3u8Response.url || streamM3u8Url);
            }
        }
        let backupPlayerTypeInfo = '';
        for (let i = 0; i < playerTypes.length; i++) {
            const playerType = playerTypes[i];
            if (!streamInfo.BackupEncodingsStatus.has(playerType)) {
                try {
                    const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, playerType);
                    const accessToken = accessTokenResponse?.status === 200 ? await accessTokenResponse.json() : null;
                    // Embed tokens have been seen without the data wrapper
                    const token = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken;
                    if (token) {
                        const urlInfo = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + streamInfo.UsherParams);
                        urlInfo.searchParams.set('sig', token.signature);
                        urlInfo.searchParams.set('token', token.value);
                        const candidate = parseBackupCandidate(playerType);
                        if (candidate.hasPlatform) {
                            urlInfo.searchParams.set('player_type', candidate.playerType);
                        }
                        const encodingsM3u8Response = await fetchBackup(realFetch, urlInfo.href);
                        if (encodingsM3u8Response != null && encodingsM3u8Response.status === 200) {
                            let encodingsM3u8 = absolutePlaylist(await encodingsM3u8Response.text(), encodingsM3u8Response.url || urlInfo.href);
                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, resolutionInfo);
                            const streamM3u8Response = streamM3u8Url ? await fetchBackup(realFetch, streamM3u8Url) : null;
                            if (streamM3u8Response?.status === 200) {
                                const backTextStr = absolutePlaylist(await streamM3u8Response.text(), streamM3u8Response.url || streamM3u8Url);
                                if ((!backTextStr.includes(AD_SIGNIFIER) && (SimulatedAdsDepth == 0 || i >= SimulatedAdsDepth - 1)) || i >= playerTypes.length - 1) {
                                    result = backTextStr;
                                    backupPlayerTypeInfo = ' (' + playerType + ')';
                                    streamInfo.BackupEncodingsStatus.set(playerType, 1);
                                    streamInfo.BackupEncodingsPlayerTypeIndex = i;
                                    if (streamInfo.Encodings != null) {
                                        // Low resolution streams will reduce the number of resolutions in the UI. To fix this we merge the low res URLs into the main m3u8
                                        const normalEncodingsM3u8 = streamInfo.Encodings;
                                        const normalLines = absolutePlaylist(normalEncodingsM3u8, streamInfo.EncodingsBaseUrl).replaceAll('\r', '').split('\n');
                                        const backupLines = encodingsM3u8.replaceAll('\r', '').split('\n');
                                        for (let j = 0; j < normalLines.length - 1; j++) {
                                            if (normalLines[j].startsWith('#EXT-X-STREAM-INF')) {
                                                const resSettings = parseAttributes(normalLines[j].substring(normalLines[j].indexOf(':') + 1));
                                                const resolution = streamInfo.Urls.get(normalLines[j + 1].trimEnd());
                                                if (!resolution) continue;
                                                const lowResUrl = getStreamUrlForResolution(encodingsM3u8, resolution);
                                                const lowResIndex = backupLines.findIndex((line, index) =>
                                                    line.startsWith('#EXT-X-STREAM-INF') && backupLines[index + 1]?.trimEnd() === lowResUrl);
                                                if (!lowResUrl || lowResIndex === -1) continue;
                                                const lowResInf = backupLines[lowResIndex];
                                                const lowResSettings = parseAttributes(lowResInf.substring(lowResInf.indexOf(':') + 1));
                                                //console.log('map ' + resSettings['RESOLUTION'] + ' to ' + lowResSettings['RESOLUTION']);
                                                const codecsKey = 'CODECS';
                                                if (typeof resSettings[codecsKey] === 'string' && typeof lowResSettings[codecsKey] === 'string' &&
                                                    resSettings[codecsKey].length >= 3 && lowResSettings[codecsKey].length >= 3 &&
                                                    (resSettings[codecsKey].startsWith('hev') || resSettings[codecsKey].startsWith('hvc')) &&
                                                    resSettings[codecsKey].substring(0, 3) !== lowResSettings[codecsKey].substring(0, 3)
                                                ) {
                                                    console.log('swap ' + resSettings[codecsKey] + ' to ' + lowResSettings[codecsKey]);
                                                    normalLines[j] = normalLines[j].replace(/CODECS="[^"]+"/, `CODECS="${lowResSettings[codecsKey]}"`);
                                                    console.log(normalLines[j]);
                                                }
                                                normalLines[j + 1] = lowResUrl + ' '.repeat(j + 1);// The stream doesn't load unless each url line is unique
                                            }
                                        }
                                        encodingsM3u8 = normalLines.join('\n');
                                    }
                                    streamInfo.BackupEncodings = encodingsM3u8;
                                    setStreamInfoUrls(streamInfo, encodingsM3u8, streamInfo.EncodingsBaseUrl, true);
                                }
                            }
                        }
                    }
                } catch (err) { console.error(err); }
                if (streamInfo.BackupEncodingsStatus.get(playerType) === 1) {
                    break;
                } else {
                    streamInfo.BackupEncodingsStatus.set(playerType, 0);
                }
            }
        }
        console.log('Found ads, switch to backup' + backupPlayerTypeInfo);
        if (reloadPlayer) {
            postMessage({key:'UboReloadPlayer'});
        }
        updateAdblockBannerForStream(streamInfo);
        return result;
    }
    function stripAdSegments(textStr, stripAllSegments, streamInfo, baseUrl) {
        let hasStrippedAdSegments = false;
        const hasAdMetadata = textStr.includes(AD_SIGNIFIER);
        const lines = textStr.replaceAll('\r', '').split('\n');
        const newAdUrl = 'https://twitch.tv';
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            // Remove tracking urls which appear in the overlay UI
            line = line
                .replaceAll(/(X-TV-TWITCH-AD-URL=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`)
                .replaceAll(/(X-TV-TWITCH-AD-CLICK-TRACKING-URL=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`);
            lines[i] = line;
            if (line.startsWith('#EXTINF')) {
                const segmentUrl = segmentUrlAfter(lines, i, baseUrl);
                if (!segmentUrl) continue;
                if (stripAllSegments || AllSegmentsAreAdSegments || (hasAdMetadata && !line.includes(',live'))) {
                    if (!AdSegmentCache.has(segmentUrl)) streamInfo.NumStrippedAdSegments++;
                    AdSegmentCache.set(segmentUrl, Date.now());
                    hasStrippedAdSegments = true;
                } else {
                    // The same URL can become live again as the playlist window advances.
                    AdSegmentCache.delete(segmentUrl);
                }
            }
        }
        if (hasStrippedAdSegments || hasAdMetadata) {
            for (let i = 0; i < lines.length; i++) {
                // No low latency during ads (otherwise it's possible for the player to prefetch and display ad segments)
                if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    lines[i] = '';
                }
            }
        }
        if (!hasStrippedAdSegments) {
            streamInfo.NumStrippedAdSegments = 0;
        }
        streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
        AdSegmentCache.forEach((value, key, map) => {
            if (value < Date.now() - 120000) {
                map.delete(key);
            }
        });
        return lines.join('\n');
    }
    async function processM3U8(url, textStr, realFetch) {
        const streamInfo = StreamInfosByUrl[url];
        if (!streamInfo) {
            return textStr;
        }
        const currentResolution = streamInfo.Urls.get(url);
        if (!currentResolution) {
            // Variants without a resolution (audio only) have no matching backup, so their ads are stripped instead
            if (IsAdStrippingEnabled) {
                textStr = stripAdSegments(textStr, false, streamInfo, url);
                updateAdblockBannerForStream(streamInfo);
            }
            return textStr;
        }
        const haveAdTags = textStr.includes(AD_SIGNIFIER) || (SimulatedAdsDepth > 0 && (!streamInfo.BackupEncodings || !streamInfo.BackupEncodings.includes(url) || SimulatedAdsDepth - 1 > streamInfo.BackupEncodingsPlayerTypeIndex));
        if (!haveAdTags && !streamInfo.BackupEncodings) {
            streamInfo.BackupEncodingsStatus.clear();
            streamInfo.RequestedAds.clear();
        }
        if (streamInfo.BackupEncodings && streamInfo.FirstVariantUrl) {
            const streamM3u8Url = streamInfo.FirstVariantUrl;
            const streamM3u8Response = await fetchBackup(realFetch, streamM3u8Url).catch(() => null);
            if (streamM3u8Response?.status == 200) {
                const streamM3u8 = await streamM3u8Response.text();
                if (streamM3u8 != null) {
                    if (!streamM3u8.includes(AD_SIGNIFIER) && SimulatedAdsDepth == 0) {
                        console.log('No more ads on main stream. Triggering player reload to go back to main stream...');
                        streamInfo.IsMovingOffBackupEncodings = true;
                        streamInfo.BackupEncodings = null;
                        streamInfo.BackupEncodingsStatus.clear();
                        // The player keeps fetching the backup variants until it reloads, so they stay mapped (and stripped) until then
                        streamInfo.RequestedAds.clear();
                        streamInfo.BackupEncodingsPlayerTypeIndex = -1;
                        postMessage({key:'UboReloadPlayer'});
                    } else if (!streamM3u8.includes('"MIDROLL"') && !streamM3u8.includes('"midroll"')) {
                        const lines = streamM3u8.replaceAll('\r', '').split('\n');
                        const baseUrl = streamM3u8Response.url || streamM3u8Url;
                        for (let i = 0; i < lines.length; i++) {
                            const line = lines[i];
                            const adSegmentUrl = line.startsWith('#EXTINF') && !line.includes(LIVE_SIGNIFIER) ? segmentUrlAfter(lines, i, baseUrl) : null;
                            if (adSegmentUrl && !streamInfo.RequestedAds.has(adSegmentUrl)) {
                                // Only request one .ts file per .m3u8 request to avoid making too many requests
                                streamInfo.RequestedAds.add(adSegmentUrl);
                                if (streamInfo.RequestedAds.size > 256) {
                                    streamInfo.RequestedAds.delete(streamInfo.RequestedAds.values().next().value);
                                }
                                fetch(adSegmentUrl).then(response => response.blob()).catch(() => {});
                                break;
                            }
                        }
                    }
                }
            }
            if (streamInfo.BackupEncodings && haveAdTags) {
                textStr = await onFoundAd(streamInfo, textStr, true, realFetch, url, currentResolution);
            }
        } else if (haveAdTags && !streamInfo.IsMovingOffBackupEncodings) {
            textStr = await onFoundAd(streamInfo, textStr, true, realFetch, url, currentResolution);
        }
        if (IsAdStrippingEnabled) {
            textStr = stripAdSegments(textStr, false, streamInfo, url);
        }
        updateAdblockBannerForStream(streamInfo);
        return textStr;
    }
    function forgetStreamInfo(previous) {
        for (const url of [...previous.VariantUrls, ...previous.BackupVariantUrls]) {
            if (StreamInfosByUrl[url] === previous) delete StreamInfosByUrl[url];
        }
        delete StreamInfos[previous.ChannelName];
        StreamInfoOrder.delete(previous.ChannelName);
    }

    function retainStreamInfo(streamInfo) {
        const name = streamInfo.ChannelName;
        const previous = StreamInfos[name];
        if (previous && previous !== streamInfo) forgetStreamInfo(previous);
        StreamInfos[name] = streamInfo;
        StreamInfoOrder.delete(name);
        StreamInfoOrder.add(name);
        if (StreamInfoOrder.size > 16) {
            forgetStreamInfo(StreamInfos[StreamInfoOrder.values().next().value]);
        }
    }

    function clearBackupVariants(streamInfo) {
        for (const url of streamInfo.BackupVariantUrls) {
            if (!streamInfo.VariantUrls.has(url)) {
                if (StreamInfosByUrl[url] === streamInfo) delete StreamInfosByUrl[url];
                streamInfo.Urls.delete(url);
            }
        }
        streamInfo.BackupVariantUrls.clear();
    }

    function resolvePlaylistUri(uri, baseUrl) {
        try {
            const url = new URL(uri.trim(), baseUrl);
            return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
        } catch {
            return null;
        }
    }

    // Tags may appear between #EXTINF and its URI. Returns the absolute URL of the segment the player fetches.
    function segmentUrlAfter(lines, extinfIndex, baseUrl) {
        let index = extinfIndex + 1;
        while (index < lines.length && lines[index].startsWith('#') && !lines[index].startsWith('#EXTINF')) index++;
        const uri = lines[index];
        return uri && !uri.startsWith('#') ? resolvePlaylistUri(uri, baseUrl) : null;
    }

    async function fetchBackup(realFetch, url) {
        let timer;
        try {
            return await Promise.race([
                realFetch(url),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Backup stream request timed out')), OPT_BACKUP_REQUEST_TIMEOUT);
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    // 'site-IOS' is player type 'site' requested on platform 'ios'. Unsuffixed types use 'web', except autoplay.
    // An '-ALT' suffix always requests a signed-out token.
    function parseBackupCandidate(candidate) {
        const signedOut = candidate.endsWith('-ALT');
        let playerType = candidate.replace('-ALT', '');
        const requested = playerType;
        let platform = playerType === 'autoplay' ? 'android' : 'web';
        const dash = playerType.lastIndexOf('-');
        if (dash > 0) {
            const suffix = playerType.slice(dash + 1).toLowerCase();
            if (['ios', 'android', 'ps4', 'web'].includes(suffix)) {
                playerType = playerType.slice(0, dash);
                platform = suffix;
            }
        }
        return { playerType, platform, hasPlatform: playerType !== requested, signedOut };
    }

    function absolutePlaylist(text, baseUrl) {
        return text.split('\n').map(line => {
            if (!line.trim() || /^[a-z][a-z\d+.-]*:/i.test(line.trimStart())) {
                return line;
            }
            if (line.startsWith('#')) {
                return line.replace(/\bURI="([^"]+)"/g, (attribute, uri) => {
                    if (/^[a-z][a-z\d+.-]*:/i.test(uri)) return attribute;
                    const url = resolvePlaylistUri(uri, baseUrl);
                    return url ? 'URI="' + url + '"' : attribute;
                });
            }
            return resolvePlaylistUri(line, baseUrl) ?? line;
        }).join('\n');
    }

    async function isVariantAvailable(realFetch, url) {
        if (!url) return false;
        try {
            return (await realFetch(url)).status === 200;
        } catch {
            return false;
        }
    }

    function playlistResponse(response, original, updated) {
        if (updated === original) return response;
        const headers = new Headers(response.headers);
        headers.delete('Content-Length');
        headers.delete('Content-Encoding');
        const result = new Response(updated, {
            status: response.status,
            statusText: response.statusText,
            headers,
        });
        Object.defineProperties(result, {
            url: {value: response.url},
            redirected: {value: response.redirected},
            type: {value: response.type},
        });
        return result;
    }

    function hookWorkerFetch() {
        console.log('hookWorkerFetch (video-swap-new)');
        const realFetch = fetch;
        fetch = async function(url, options) {
            if (typeof url === 'string') {
                url = url.trimEnd();
                const cachedAdTime = AdSegmentCache.get(url);
                if (cachedAdTime !== undefined && cachedAdTime < Date.now() - 120000) AdSegmentCache.delete(url);
                if (AdSegmentCache.has(url)) {
                    return new Promise(function(resolve, reject) {
                        const send = function() {
                            return realFetch('data:video/mp4;base64,AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA', options).then(function(response) {
                                resolve(response);
                            })['catch'](function(err) {
                                reject(err);
                            });
                        };
                        send();
                    });
                }
                const isMasterPlaylist = url.includes('/channel/hls/') && !url.includes('picture-by-picture');
                if (!isMasterPlaylist && (StreamInfosByUrl[url] || url.split(/[?#]/, 1)[0].endsWith('.m3u8'))) {
                    const response = await realFetch(url, options);
                    if (response.status !== 200) return response;
                    const original = await response.clone().text();
                    try {
                        return playlistResponse(response, original, await processM3U8(url, original, realFetch));
                    } catch {
                        console.error('Could not process Twitch media playlist');
                        return response;
                    }
                } else if (isMasterPlaylist) {
                    V2API = url.includes('/api/v2/');
                    const channelName = (new URL(url)).pathname.match(/([^\/]+)(?=\.\w+$)/)[0];
                    if (OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE) {
                        // parent_domains is used to determine if the player is embeded and stripping it gets rid of fake ads
                        const tempUrl = new URL(url);
                        tempUrl.searchParams.delete('parent_domains');
                        url = tempUrl.toString();
                    }
                    const response = await realFetch(url, options);
                    if (response.status !== 200) return response;
                    const original = await response.clone().text();
                    try {
                        const baseUrl = response.url || url;
                        let streamInfo = StreamInfos[channelName];
                        if (streamInfo && !await isVariantAvailable(realFetch, streamInfo.FirstVariantUrl)) {
                            streamInfo = null;
                        }
                        if (!streamInfo) {
                            streamInfo = {
                                RequestedAds: new Set(),
                                Encodings: original,
                                EncodingsBaseUrl: baseUrl,
                                FirstVariantUrl: null,
                                BackupEncodings: null,
                                BackupEncodingsStatus: new Map(),
                                BackupEncodingsPlayerTypeIndex: -1,
                                IsMovingOffBackupEncodings: false,
                                IsMidroll: false,
                                IsStrippingAdSegments: false,
                                NumStrippedAdSegments: 0,
                                ChannelName: channelName,
                                UsherParams: (new URL(url)).search,
                                Urls: new Map(),
                                VariantUrls: new Set(),
                                BackupVariantUrls: new Set(),
                            };
                            setStreamInfoUrls(streamInfo, original, baseUrl);
                            retainStreamInfo(streamInfo);
                            const resolutionInfo = streamInfo.Urls.values().next().value;
                            if (resolutionInfo) {
                                const mediaResponse = await realFetch(resolutionInfo.Url);
                                if (mediaResponse.status === 200) {
                                    const media = await mediaResponse.text();
                                    if (media.includes(AD_SIGNIFIER) || SimulatedAdsDepth > 0) {
                                        await onFoundAd(streamInfo, media, false, realFetch, resolutionInfo.Url, resolutionInfo);
                                    }
                                }
                            }
                        } else {
                            retainStreamInfo(streamInfo);
                        }
                        streamInfo.IsMovingOffBackupEncodings = false;
                        if (!streamInfo.BackupEncodings) clearBackupVariants(streamInfo);
                        const updated = replaceServerTimeInM3u8(streamInfo.BackupEncodings || streamInfo.Encodings, getServerTimeFromM3u8(original));
                        streamInfo.UsherParams = new URL(url).search;
                        const cachedBase = new URL(streamInfo.EncodingsBaseUrl);
                        const currentBase = new URL(baseUrl);
                        const changedLocation = cachedBase.origin !== currentBase.origin || cachedBase.pathname !== currentBase.pathname;
                        return playlistResponse(response, original, changedLocation ? absolutePlaylist(updated, cachedBase.href) : updated);
                    } catch {
                        console.error('Could not process Twitch master playlist');
                        return response;
                    }
                }
            }
            return realFetch.apply(this, arguments);
        }
    }
    function getServerTimeFromM3u8(encodingsM3u8) {
        if (V2API) {
            const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
            return matches?.[1] ?? null;
        }
        const matches = encodingsM3u8.match('SERVER-TIME="([0-9.]+)"');
        return matches?.[1] ?? null;
    }
    function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
        if (V2API) {
            return newServerTime ? encodingsM3u8.replace(/(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/, `$1${newServerTime}$2`) : encodingsM3u8;
        }
        return newServerTime ? encodingsM3u8.replace(new RegExp('(SERVER-TIME=")[0-9.]+"'), `SERVER-TIME="${newServerTime}"`) : encodingsM3u8;
    }
    function getStreamUrlForResolution(encodingsM3u8, resolutionInfo) {
        const encodingsLines = encodingsM3u8.replaceAll('\r', '').split('\n');
        const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
        let matchedResolutionUrl = null;
        let matchedFrameRate = false;
        let closestResolutionUrl = null;
        let closestResolutionDifference = Infinity;
        for (let i = 0; i < encodingsLines.length - 1; i++) {
            if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && encodingsLines[i + 1].includes('.m3u8')) {
                const attributes = parseAttributes(encodingsLines[i]);
                const resolution = attributes['RESOLUTION'];
                const frameRate = attributes['FRAME-RATE'];
                if (resolution) {
                    if (resolution == resolutionInfo.Resolution && (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))) {
                        matchedResolutionUrl = encodingsLines[i + 1];
                        matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                        if (matchedFrameRate) {
                            return matchedResolutionUrl.trimEnd();
                        }
                    }
                    const [width, height] = resolution.split('x').map(Number);
                    const difference = Math.abs((width * height) - (targetWidth * targetHeight));
                    if (difference < closestResolutionDifference) {
                        closestResolutionUrl = encodingsLines[i + 1];
                        closestResolutionDifference = difference;
                    }
                }
            }
        }
        return closestResolutionUrl?.trimEnd() ?? null;
    }
    function getAccessToken(channelName, candidate) {
        const { playerType, platform, signedOut } = parseBackupCandidate(candidate);
        const body = {
            operationName: 'PlaybackAccessToken',
            variables: {
                isLive: true,
                login: channelName,
                isVod: false,
                vodID: "",
                playerType: playerType,
                platform: platform
            },
            extensions: {
                persistedQuery: {
                    version:1,
                    sha256Hash:"ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"
                }
            }
        };
        return gqlRequest(body, signedOut || OPT_BACKUP_TOKENS_SIGNED_OUT);
    }
    function randomDeviceId() {
        const characters = 'abcdefghijklmnopqrstuvwxyz0123456789';
        let id = '';
        for (let i = 0; i < 32; i++) {
            id += characters.charAt(Math.floor(Math.random() * characters.length));
        }
        return id;
    }
    function gqlRequest(body, signedOut) {
        gql_device_id ||= randomDeviceId();
        let headers = {
            'Client-Id': CLIENT_ID,
            'X-Device-Id': gql_device_id,
            'Authorization': AuthorizationHeader,
            ...(ClientIntegrityHeader && {'Client-Integrity': ClientIntegrityHeader})
        };
        if (signedOut) {
            // What a signed-out viewer sends: no login or integrity token, and its own device ID.
            // The page sends this cross-origin without cookies, so leaving out the headers is enough.
            SignedOutDeviceID ||= randomDeviceId();
            headers = {
                'Client-Id': CLIENT_ID,
                'X-Device-Id': SignedOutDeviceID
            };
        }
        return new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).substring(2, 15);
            const fetchRequest = {
                id: requestId,
                url: 'https://gql.twitch.tv/gql',
                options: {
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers
                }
            };
            const timeout = setTimeout(() => {
                pendingFetchRequests.delete(requestId);
                reject(new Error('Twitch playback request timed out'));
            }, 10000);
            pendingFetchRequests.set(requestId, {
                resolve,
                reject,
                timeout,
            });
            postMessage({
                key: 'FetchRequest',
                value: fetchRequest
            });
        });
    }
    function parseAttributes(str) {
        return Object.fromEntries(
            str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
                .filter(Boolean)
                .map(x => {
                    const idx = x.indexOf('=');
                    const key = x.substring(0, idx);
                    const value = x.substring(idx +1);
                    const num = Number(value);
                    return [key, Number.isNaN(num) ? value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value : num]
                }));
    }
    function postTwitchWorkerMessage(key, value) {
        twitchWorkers.forEach((worker) => {
            worker.postMessage({key: key, value: value});
        });
    }
    async function handleWorkerFetchRequest(fetchRequest) {
        try {
            const response = await window.realFetch(fetchRequest.url, fetchRequest.options);
            const responseBody = await response.text();
            const responseObject = {
                id: fetchRequest.id,
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers.entries()),
                body: responseBody
            };
            return responseObject;
        } catch (error) {
            return {
                id: fetchRequest.id,
                error: error.message
            };
        }
    }
    // Ad breaks that are not stitched into the video come from the page: the player asks Twitch whether it may
    // show one, then fetches and plays it over the video. It fetches nothing when the answer carries a reason to
    // decline, which is how Twitch exempts viewers itself.
    async function declineClientAds(response, operations) {
        try {
            const answers = await response.clone().json();
            const list = Array.isArray(answers) ? answers : [answers];
            let declined = false;
            operations.forEach((operation, index) => {
                const state = operation?.operationName === 'VideoAdRequestDecline' && list[index]?.data?.adContext?.declineState;
                if (state && !state.reason) {
                    state.shouldDecline = true;
                    state.reason = 'reason_channeladfree';
                    declined = true;
                }
            });
            return declined ? withAnswers(response, answers) : response;
        } catch {
            return response;
        }
    }
    function withAnswers(response, answers) {
        const headers = new Headers(response.headers);
        headers.delete('content-encoding');
        headers.delete('content-length');
        return new Response(JSON.stringify(answers), {status: response.status, statusText: response.statusText, headers});
    }
    function pastBroadcastToken(answer) {
        try {
            return JSON.parse(answer.data.videoPlaybackAccessToken.value);
        } catch {
            return null;
        }
    }
    // Twitch may pick a signed-in viewer for the stitched ad breaks by their account, so their token still asks
    // for them. The token of a signed-out viewer does not; it is used when such a viewer may watch the recording
    // in every quality it has up to 1080p, which is as far as a signed-out token goes.
    async function withoutStitchedAds(response, operations, askSignedOut) {
        try {
            const answers = await response.clone().json();
            const list = Array.isArray(answers) ? answers : [answers];
            const stitched = list.filter(answer => pastBroadcastToken(answer)?.vod_ssai_options?.enabled);
            if (!stitched.length) {
                return response;
            }
            const signedOut = await (await askSignedOut(stitched.map(answer => operations[list.indexOf(answer)]))).json();
            let exchanged = false;
            stitched.forEach((answer, index) => {
                const token = pastBroadcastToken(signedOut[index]);
                const subscribersOnly = token?.authorization?.forbidden || token?.chansub?.restricted_bitrates?.length;
                if (token && !token.vod_ssai_options?.enabled && !subscribersOnly) {
                    answer.data.videoPlaybackAccessToken = signedOut[index].data.videoPlaybackAccessToken;
                    exchanged = true;
                }
            });
            return exchanged ? withAnswers(response, answers) : response;
        } catch {
            return response;
        }
    }
    function hookFetch() {
        const realFetch = window.fetch;
        window.realFetch = realFetch;
        window.fetch = async function(input, init, ...args) {
            const request = input instanceof Request ? input : null;
            let headers;
            try {
                const url = new URL(request ? request.url : input, window.location.href);
                if (url.origin !== 'https://gql.twitch.tv' || url.pathname !== '/gql') {
                    return realFetch.apply(this, arguments);
                }
                headers = new Headers(init?.headers ?? request?.headers);
            } catch {
                return realFetch.apply(this, arguments);
            }
            const deviceId = headers.get('x-device-id') ?? headers.get('device-id');
            if (deviceId !== null && deviceId !== gql_device_id) {
                postTwitchWorkerMessage('UboUpdateDeviceId', gql_device_id = deviceId);
            }
            const integrity = headers.get('client-integrity');
            if (integrity !== null && integrity !== ClientIntegrityHeader) {
                postTwitchWorkerMessage('UpdateClientIntegrityHeader', ClientIntegrityHeader = integrity);
            }
            const authorization = headers.get('authorization');
            if (authorization !== null && authorization !== AuthorizationHeader) {
                postTwitchWorkerMessage('UpdateAuthorizationHeader', AuthorizationHeader = authorization);
            }
            let parsed;
            try {
                const body = typeof init?.body === 'string' ? init.body
                    : init?.body == null && request?.body ? await request.clone().text() : null;
                if (!body) {
                    return realFetch.apply(this, arguments);
                }
                parsed = JSON.parse(body);
            } catch {
                return realFetch.apply(this, arguments);
            }
            const operations = Array.isArray(parsed) ? parsed : [parsed];
            const isMiniPlayer = operation => operation?.operationName === 'PlaybackAccessToken'
                && operation.variables?.playerType === 'picture-by-picture';
            if (operations.length && operations.every(isMiniPlayer)) {
                return realFetch.call(this, input, {...init, body: ''}, ...args);
            }
            let changed = false;
            let pastBroadcast = false;
            for (const operation of operations) {
                // A video's own page asks first from a script in its HTML, under the second name
                pastBroadcast ||= operation?.variables?.isVod === true
                    && ['PlaybackAccessToken', 'PlaybackAccessToken_Template'].includes(operation.operationName);
                if (operation?.operationName !== 'PlaybackAccessToken' || isMiniPlayer(operation)) {
                    continue;
                }
                const playerType = operation.variables?.playerType;
                if (OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE && typeof playerType === 'string' && playerType && playerType !== OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE) {
                    operation.variables.playerType = OPT_FORCE_ACCESS_TOKEN_PLAYER_TYPE;
                    changed = true;
                }
            }
            if (pastBroadcast) {
                // Twitch stitches ad breaks into a past broadcast for the devices it picks by this ID, and serves
                // the plain recording when the request for its access token has none.
                headers.delete('x-device-id');
                headers.delete('device-id');
            }
            let response = changed || pastBroadcast
                ? realFetch.call(this, input, {...init, ...(pastBroadcast && {headers}), ...(changed && {body: JSON.stringify(parsed)})}, ...args)
                : realFetch.apply(this, arguments);
            if (pastBroadcast) {
                response = withoutStitchedAds(await response, operations, tokenRequests => {
                    const signedOut = new Headers(headers);
                    for (const name of ['authorization', 'client-integrity', 'client-session-id']) {
                        signedOut.delete(name);
                    }
                    return realFetch.call(window, 'https://gql.twitch.tv/gql', {method: 'POST', headers: signedOut, body: JSON.stringify(tokenRequests)});
                });
            }
            if (operations.some(operation => operation?.operationName === 'VideoAdRequestDecline')) {
                response = declineClientAds(await response, operations);
            }
            return response;
        };
    }
    function updateAdblockBanner(data) {
        const playerRootDiv = document.querySelector('.video-player');
        if (playerRootDiv != null) {
            let adBlockDiv = null;
            adBlockDiv = playerRootDiv.querySelector('.adblock-overlay');
            if (adBlockDiv == null) {
                adBlockDiv = document.createElement('div');
                adBlockDiv.className = 'adblock-overlay';
                adBlockDiv.innerHTML = '<div class="player-adblock-notice" role="status" aria-live="polite" style="position: absolute; top: 8px; left: 8px; padding: 4px 8px; border-radius: 4px; color: #fff; background-color: rgba(0, 0, 0, 0.8); font-size: 13px; line-height: 20px; pointer-events: none;"><p style="margin: 0;"></p></div>';
                adBlockDiv.style.display = 'none';
                adBlockDiv.P = adBlockDiv.querySelector('p');
                playerRootDiv.appendChild(adBlockDiv);
            }
            if (adBlockDiv != null) {
                if (!twitchPlayerAndState?.player?.core || !twitchPlayerAndState?.state) {
                    twitchPlayerAndState = getPlayerAndState();
                }
                const isLive = twitchPlayerAndState?.state?.props?.content?.type === 'live';
                adBlockDiv.P.textContent = data.isStrippingAdSegments
                    ? 'Ads blocked - waiting for ad-free video'
                    : 'Blocking' + (data.isMidroll ? ' midroll' : '') + ' ads';
                adBlockDiv.style.display = data.hasAds && isLive ? 'block' : 'none';
            }
        }
    }
    function monitorLiveStatus() {
        if (!twitchPlayerAndState?.player?.core || !twitchPlayerAndState?.state) {
            twitchPlayerAndState = getPlayerAndState();
        }
        const isLive = twitchPlayerAndState?.state?.props?.content?.type === 'live';
        if (!isLive) {
            updateAdblockBanner({
                hasAds: false
            });
        }
        setTimeout(monitorLiveStatus, 1000);
    }
    function getPlayerAndState() {
        function findReactNode(root, constraint) {
            if (root.stateNode && constraint(root.stateNode)) {
                return root.stateNode;
            }
            let node = root.child;
            while (node) {
                const result = findReactNode(node, constraint);
                if (result) {
                    return result;
                }
                node = node.sibling;
            }
            return null;
        }
        function findReactRootNode() {
            let reactRootNode = null;
            const rootNode = document.querySelector('#root');
            if (rootNode && rootNode._reactRootContainer && rootNode._reactRootContainer._internalRoot && rootNode._reactRootContainer._internalRoot.current) {
                reactRootNode = rootNode._reactRootContainer._internalRoot.current;
            }
            if (reactRootNode == null && rootNode != null) {
                const containerName = Object.keys(rootNode).find(x => x.startsWith('__reactContainer'));
                if (containerName != null) {
                    reactRootNode = rootNode[containerName];
                }
            }
            return reactRootNode;
        }
        const reactRootNode = findReactRootNode();
        if (!reactRootNode) {
            return null;
        }
        let player = findReactNode(reactRootNode, node => node.setPlayerActive && node.props && node.props.mediaPlayerInstance);
        player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
        if (player?.playerInstance) {
            player = player.playerInstance;
        }
        const playerState = findReactNode(reactRootNode, node => node.setSrc && node.setInitialPlaybackSettings);
        return  {
            player: player,
            state: playerState
        };
    }
    let restorePlayerPreferences = null;
    function preparePlayerPreferences(player) {
        restorePlayerPreferences?.();
        const state = player?.core?.state;
        const values = [
            ['video-muted', typeof state?.muted === 'boolean' ? JSON.stringify({default: state.muted}) : null],
            ['volume', Number.isFinite(state?.volume) ? String(state.volume) : null],
            ['video-quality', state?.quality?.group ? JSON.stringify({default: state.quality.group}) : null],
        ];
        const temporaryWrites = [];
        for (const [key, temporary] of values) {
            if (temporary === null) continue;
            try {
                const original = localStorage.getItem(key);
                if (original === temporary) continue;
                localStorage.setItem(key, temporary);
                temporaryWrites.push({key, original, temporary});
            } catch {}
        }
        if (!temporaryWrites.length) return;
        const timer = setTimeout(restore, 3000);
        restorePlayerPreferences = restore;

        function restore() {
            clearTimeout(timer);
            for (const {key, original, temporary} of temporaryWrites) {
                try {
                    if (localStorage.getItem(key) !== temporary) continue;
                    if (original === null) localStorage.removeItem(key);
                    else localStorage.setItem(key, original);
                } catch {}
            }
            restorePlayerPreferences = null;
        }
    }
    function reloadTwitchPlayer(isPausePlay) {
        const playerAndState = getPlayerAndState();
        if (!playerAndState) {
            console.log('Could not find react root');
            return;
        }
        const player = playerAndState.player;
        const playerState = playerAndState.state;
        if (!player) {
            console.log('Could not find player');
            return;
        }
        if (!playerState) {
            console.log('Could not find player state');
            return;
        }
        if (player.isPaused() || player.core?.paused) {
            return;
        }
        if (isPausePlay) {
            player.pause();
            player.play();
            return;
        }
        if (localStorageHookFailed) preparePlayerPreferences(player);
        playerState.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
        player.play();
    }
    function onContentLoaded() {
        // This stops Twitch from pausing the player when in another tab and an ad shows.
        // Taken from https://github.com/saucettv/VideoAdBlockForTwitch/blob/cefce9d2b565769c77e3666ac8234c3acfe20d83/chrome/content.js#L30
        try {
            Object.defineProperty(document, 'visibilityState', {
                get() {
                    return 'visible';
                }
            });
        }catch{}
        let hidden = document.__lookupGetter__('hidden');
        let webkitHidden = document.__lookupGetter__('webkitHidden');
        try {
            Object.defineProperty(document, 'hidden', {
                get() {
                    return false;
                }
            });
        }catch{}
        const block = e => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
        };
        let wasVideoPlaying = true;
        const visibilityChange = e => {
            if (typeof chrome !== 'undefined') {
                const videos = document.getElementsByTagName('video');
                if (videos.length > 0) {
                    if (hidden.apply(document) === true || (webkitHidden && webkitHidden.apply(document) === true)) {
                        wasVideoPlaying = !videos[0].paused && !videos[0].ended;
                    } else if (wasVideoPlaying && !videos[0].ended && videos[0].paused && videos[0].muted) {
                        videos[0].play();
                    }
                }
            }
            block(e);
        };
        document.addEventListener('visibilitychange', visibilityChange, true);
        document.addEventListener('webkitvisibilitychange', visibilityChange, true);
        document.addEventListener('mozvisibilitychange', visibilityChange, true);
        document.addEventListener('hasFocus', block, true);
        try {
            if (/Firefox/.test(navigator.userAgent)) {
                Object.defineProperty(document, 'mozHidden', {
                    get() {
                        return false;
                    }
                });
            } else {
                Object.defineProperty(document, 'webkitHidden', {
                    get() {
                        return false;
                    }
                });
            }
        }catch{}
        // Hooks for preserving volume / resolution
        try {
            const keysToCache = [
                'video-quality',
                'video-muted',
                'volume',
                'lowLatencyModeEnabled',// Low Latency
                'persistenceEnabled',// Mini Player
            ];
            const cachedValues = new Map();
            for (let i = 0; i < keysToCache.length; i++) {
                cachedValues.set(keysToCache[i], localStorage.getItem(keysToCache[i]));
            }
            const realSetItem = localStorage.setItem;
            localStorage.setItem = function(key, value) {
                if (cachedValues.has(key)) {
                    cachedValues.set(key, value);
                }
                realSetItem.apply(this, arguments);
            };
            const realGetItem = localStorage.getItem;
            localStorage.getItem = function(key) {
                if (cachedValues.has(key)) {
                    return cachedValues.get(key);
                }
                return realGetItem.apply(this, arguments);
            };
            if (!localStorage.getItem.toString().includes(Object.keys({cachedValues})[0])) {
                // These hooks are useful to preserve player state on player reload
                // Firefox doesn't allow hooking of localStorage functions but chrome does
                localStorageHookFailed = true;
            }
        } catch (err) {
            console.log('localStorageHooks failed ' + err)
            localStorageHookFailed = true;
        }
    }
    window.reloadTwitchPlayer = reloadTwitchPlayer;
    declareOptions(window);
    hookWindowWorker();
    hookFetch();
    monitorLiveStatus();
    if (document.readyState === "complete" || document.readyState === "loaded" || document.readyState === "interactive") {
        onContentLoaded();
    } else {
        window.addEventListener("DOMContentLoaded", function() {
            onContentLoaded();
        });
    }
    window.simulateAds = (depth) => {
        if (depth === undefined || depth < 0) {
            console.log('Ad depth paramter required (0 = no simulated ad, 1+ = use backup player for given depth)');
            return;
        }
        postTwitchWorkerMessage('SimulateAds', depth);
    };
    window.allSegmentsAreAdSegments = () => {
        postTwitchWorkerMessage('AllSegmentsAreAdSegments');
    };
})();
