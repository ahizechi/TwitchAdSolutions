// ==UserScript==
// @name         TwitchAdSolutions (vaft)
// @namespace    https://github.com/pixeltris/TwitchAdSolutions
// @version      38.1.0
// @description  Multiple solutions for blocking Twitch ads (vaft)
// @updateURL    https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft.user.js
// @downloadURL  https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft.user.js
// @author       https://github.com/cleanlock/VideoAdBlockForTwitch#credits
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==
(function() {
    'use strict';
    const ourTwitchAdSolutionsVersion = 29;// Used to prevent conflicts with outdated versions of the scripts
    if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
        console.log("skipping vaft as there's another script active. ourVersion:" + ourTwitchAdSolutionsVersion + " activeVersion:" + window.twitchAdSolutionsVersion);
        return;
    }
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    function declareOptions(scope) {
        scope.AdSignifier = 'stitched';
        scope.ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        // During an ad break each of these is opened as a separate signed-out viewer of the same channel. Twitch
        // stitches ads into each viewer's playlist separately, while every viewer's segments share timestamps, so
        // a live segment from one of these takes the place of the ad segment with the same timestamp. A '-IOS',
        // '-ANDROID', '-PS4' or '-WEB' suffix requests that player type on that platform.
        scope.BackupPlayerTypes = [
            'site',
            'site-IOS',
            'site-ANDROID',
            'popout',
            'embed'
        ];
        scope.ForceAccessTokenPlayerType = 'popout';
        scope.BackupTokensSignedOut = true;// Request backup streams as a signed-out viewer. Signed-in backup streams usually carry the same ad break as the main stream
        scope.BackupRequestTimeout = 8000;// Give up on a backup stream request after this many milliseconds
        scope.AheadOfLiveWait = 12000;// Hold back ad segments that are at most this far ahead of the live video of another viewer
        scope.BackupPlaylistWait = 2000;// Wait at most this long for backup playlists before answering the player
        scope.FailedBackupRetryDelay = 15000;// Skip a backup player type whose token or playlist request failed for this many milliseconds
        // A viewer who opens a channel can get a preroll that viewers already watching do not get, so backup viewers
        // opened during that preroll have the ad too. Standby viewers are the same signed-out viewers opened ahead
        // of time by the page, for the watched channel and the live channels the page links to. A break uses their
        // live video like that of the backup viewers.
        scope.StandbyChannels = 12;// Keep standby viewers for at most this many channels
        scope.StandbyCheckDelay = 2000;// How often the page looks for channels whose next standby viewer is due (in milliseconds)
        scope.StandbyRenewDelay = 300000;// Open the next standby viewer of a channel when its newest is this old
        scope.StandbyMaxAge = 900000;// Forget a standby viewer of this age, so a channel has up to three of different ages
        scope.StandbyViewers = Object.create(null);// In the worker: channel name -> [{ Opened, EncodingsM3U8 }]
        scope.SkipPlayerReloadOnHevc = false;// If true this will skip player reload on streams which have 2k/4k quality (if you enable this and you use the 2k/4k quality setting you'll get error #4000 / #3000 / spinning wheel on chrome based browsers)
        scope.AlwaysReloadPlayerOnAd = false;// Always pause/play when entering/leaving ads
        scope.HasTriggeredPlayerReload = false;
        scope.StreamInfos = Object.create(null);
        scope.StreamInfosByUrl = Object.create(null);
        scope.StreamInfoOrder = new Set();
        scope.GQLDeviceID = null;
        scope.ClientVersion = null;
        scope.ClientSession = null;
        scope.ClientIntegrityHeader = null;
        scope.AuthorizationHeader = undefined;
        scope.SimulatedAdsDepth = 0;
        scope.PlayerBufferingFix = true;// If true this will pause/play the player when it gets stuck buffering
        scope.PlayerBufferingDelay = 600;// How often should we check the player state (in milliseconds)
        scope.PlayerBufferingSameStateCount = 3;// How many times of seeing the same player state until we trigger pause/play (it will only trigger it one time until the player state changes again)
        scope.PlayerBufferingDangerZone = 1;// The buffering time left (in seconds) when we should ignore the players playback position in the player state check
        scope.PlayerBufferingDoPlayerReload = false;// If true this will do a player reload instead of pause/play (player reloading is better at fixing the playback issues but it takes slightly longer)
        scope.PlayerBufferingMinRepeatDelay = 8000;// Minimum delay (in milliseconds) between each pause/play (this is to avoid over pressing pause/play when there are genuine buffering problems)
        scope.PlayerBufferingPrerollCheckEnabled = false;// Enable this if you're getting an immediate pause/play/reload as you open a stream (which is causing the stream to take longer to load). One problem with this being true is that it can cause the player to get stuck in some instances requiring the user to press pause/play
        scope.PlayerBufferingPrerollCheckOffset = 5;// How far the stream need to move before doing the buffering mitigation (depends on PlayerBufferingPrerollCheckEnabled being true)
        scope.V2API = false;
        scope.IsAdStrippingEnabled = true;
        scope.AdSegmentCache = new Map();
        scope.AllSegmentsAreAdSegments = false;
    }
    let isActivelyStrippingAds = false;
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
                    ${isLiveSegment.toString()}
                    ${playlistSegments.toString()}
                    ${spliceLiveSegments.toString()}
                    ${removeAdMarkers.toString()}
                    ${backupPlaylists.toString()}
                    ${backupPlaylist.toString()}
                    ${viewerPlaylist.toString()}
                    ${viewerUsherParams.toString()}
                    ${openBackup.toString()}
                    ${getStreamUrlForResolution.toString()}
                    ${processM3U8.toString()}
                    ${forgetStreamInfo.toString()}
                    ${retainStreamInfo.toString()}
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
                    ${gqlRequestOptions.toString()}
                    ${randomDeviceId.toString()}
                    ${parseAttributes.toString()}
                    ${getWasmWorkerJs.toString()}
                    ${getServerTimeFromM3u8.toString()}
                    ${replaceServerTimeInM3u8.toString()}
                    const workerString = getWasmWorkerJs(${JSON.stringify(twitchBlobUrl)});
                    declareOptions(self);
                    GQLDeviceID = ${JSON.stringify(GQLDeviceID || null)};
                    AuthorizationHeader = ${JSON.stringify(AuthorizationHeader || undefined)};
                    ClientIntegrityHeader = ${JSON.stringify(ClientIntegrityHeader || null)};
                    ClientVersion = ${JSON.stringify(ClientVersion || null)};
                    ClientSession = ${JSON.stringify(ClientSession || null)};
                    Object.assign(StandbyViewers, ${JSON.stringify(readStandby().Viewers)});
                    self.addEventListener('message', function(e) {
                        if (e.data.key == 'UpdateClientVersion') {
                            ClientVersion = e.data.value;
                        } else if (e.data.key == 'UpdateClientSession') {
                            ClientSession = e.data.value;
                        } else if (e.data.key == 'UpdateClientId') {
                            ClientID = e.data.value;
                        } else if (e.data.key == 'UpdateDeviceId') {
                            GQLDeviceID = e.data.value;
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
                        } else if (e.data.key == 'StandbyViewers') {
                            Object.assign(StandbyViewers, e.data.value);
                        } else if (e.data.key == 'TriggeredPlayerReload') {
                            HasTriggeredPlayerReload = true;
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
                `;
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
                    if (e.data.key == 'UpdateAdBlockBanner') {
                        updateAdblockBanner(e.data);
                    } else if (e.data.key == 'PauseResumePlayer') {
                        doTwitchPlayerTask(true, false);
                    } else if (e.data.key == 'ReloadPlayer') {
                        doTwitchPlayerTask(false, true);
                    } else if (e.data.key == 'PlayerStream') {
                        playerOpenedStream(e.data.value);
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
    function forgetStreamInfo(previous) {
        for (const url of previous.VariantUrls) {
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
                    timer = setTimeout(() => reject(new Error('Backup stream request timed out')), BackupRequestTimeout);
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    // 'site-IOS' is player type 'site' requested on platform 'ios'. Unsuffixed types use 'web', except autoplay.
    function parseBackupCandidate(candidate) {
        let playerType = candidate;
        let platform = candidate === 'autoplay' ? 'android' : 'web';
        const dash = candidate.lastIndexOf('-');
        if (dash > 0) {
            const suffix = candidate.slice(dash + 1).toLowerCase();
            if (['ios', 'android', 'ps4', 'web'].includes(suffix)) {
                playerType = candidate.slice(0, dash);
                platform = suffix;
            }
        }
        return { playerType, platform, hasPlatform: playerType !== candidate };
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
        console.log('hookWorkerFetch (vaft)');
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
                    if (ForceAccessTokenPlayerType) {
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
                        const encodingsM3u8 = original;
                        const serverTime = getServerTimeFromM3u8(encodingsM3u8);
                        let streamInfo = StreamInfos[channelName];
                        if (streamInfo && !await isVariantAvailable(realFetch, streamInfo.FirstVariantUrl)) {
                            streamInfo = null;
                        }
                        if (!streamInfo) {
                            streamInfo = {
                                ChannelName: channelName,
                                IsShowingAd: false,
                                EncodingsM3U8: encodingsM3u8,
                                EncodingsBaseUrl: baseUrl,
                                FirstVariantUrl: null,
                                VariantUrls: [],
                                ModifiedM3U8: null,
                                IsUsingModifiedM3U8: false,
                                UsherParams: (new URL(url)).search,
                                RequestedAds: new Set(),
                                Urls: [],// xxx.m3u8 -> { Resolution: "284x160", FrameRate: 30.0 }
                                ResolutionList: [],
                                Backups: new Map(),// player type -> { EncodingsM3U8, Opening, RetryTime }
                                SplicedSegments: new Map(),// ad segment URL -> the live segment that replaced it
                                UsingBackups: false,
                                IsMidroll: false,
                                IsStrippingAdSegments: false,
                                NumStrippedAdSegments: 0
                            };
                            const lines = encodingsM3u8.replaceAll('\r', '').split('\n');
                            for (let i = 0; i < lines.length - 1; i++) {
                                if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                    const variantUrl = resolvePlaylistUri(lines[i + 1], baseUrl);
                                    if (!variantUrl) continue;
                                    streamInfo.FirstVariantUrl ??= variantUrl;
                                    const attributes = parseAttributes(lines[i].slice(lines[i].indexOf(':') + 1));
                                    const resolution = attributes['RESOLUTION'];
                                    if (resolution) {
                                        const resolutionInfo = {
                                            Resolution: resolution,
                                            FrameRate: attributes['FRAME-RATE'],
                                            Codecs: attributes['CODECS'],
                                            Url: variantUrl
                                        };
                                        streamInfo.Urls[variantUrl] = resolutionInfo;
                                        streamInfo.ResolutionList.push(resolutionInfo);
                                    }
                                    streamInfo.VariantUrls.push(variantUrl);
                                }
                            }
                            const nonHevcResolutionList = streamInfo.ResolutionList.filter((element) => element.Codecs?.startsWith('avc') || element.Codecs?.startsWith('av0'));
                            if (AlwaysReloadPlayerOnAd || (nonHevcResolutionList.length > 0 && streamInfo.ResolutionList.some((element) => element.Codecs?.startsWith('hev') || element.Codecs?.startsWith('hvc')) && !SkipPlayerReloadOnHevc)) {
                                if (nonHevcResolutionList.length > 0) {
                                    for (let i = 0; i < lines.length - 1; i++) {
                                        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                            const resSettings = parseAttributes(lines[i].substring(lines[i].indexOf(':') + 1));
                                            const codecsKey = 'CODECS';
                                            if ((resSettings[codecsKey]?.startsWith('hev') || resSettings[codecsKey]?.startsWith('hvc')) && resSettings.RESOLUTION) {
                                                const oldResolution = resSettings['RESOLUTION'];
                                                const [targetWidth, targetHeight] = oldResolution.split('x').map(Number);
                                                const newResolutionInfo = nonHevcResolutionList.sort((a, b) => {
                                                    // TODO: Take into account 'Frame-Rate' when sorting (i.e. 1080p60 vs 1080p30)
                                                    const [streamWidthA, streamHeightA] = a.Resolution.split('x').map(Number);
                                                    const [streamWidthB, streamHeightB] = b.Resolution.split('x').map(Number);
                                                    return Math.abs((streamWidthA * streamHeightA) - (targetWidth * targetHeight)) - Math.abs((streamWidthB * streamHeightB) - (targetWidth * targetHeight));
                                                })[0];
                                                console.log('ModifiedM3U8 swap ' + resSettings[codecsKey] + ' to ' + newResolutionInfo.Codecs + ' oldRes:' + oldResolution + ' newRes:' + newResolutionInfo.Resolution);
                                                lines[i] = lines[i].replace(/CODECS="[^"]+"/, `CODECS="${newResolutionInfo.Codecs}"`);
                                                lines[i + 1] = newResolutionInfo.Url + ' '.repeat(i + 1);// The stream doesn't load unless each url line is unique
                                            }
                                        }
                                    }
                                }
                                if (nonHevcResolutionList.length > 0 || AlwaysReloadPlayerOnAd) {
                                    streamInfo.ModifiedM3U8 = lines.join('\n');
                                }
                            }
                            for (const variantUrl of streamInfo.VariantUrls) {
                                StreamInfosByUrl[variantUrl] = streamInfo;
                            }
                        }
                        retainStreamInfo(streamInfo);
                        const updated = replaceServerTimeInM3u8(streamInfo.IsUsingModifiedM3U8 ? streamInfo.ModifiedM3U8 : streamInfo.EncodingsM3U8, serverTime);
                        streamInfo.UsherParams = new URL(url).search;
                        postMessage({
                            key: 'PlayerStream',
                            value: { channel: channelName, usherParams: viewerUsherParams(streamInfo.UsherParams), v2: V2API }
                        });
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
        };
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
    function stripAdSegments(textStr, stripAllSegments, streamInfo, baseUrl) {
        let hasStrippedAdSegments = false;
        let newestSegmentStripped = false;
        const hasAdMetadata = textStr.includes(AdSignifier);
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
                newestSegmentStripped = stripAllSegments || AllSegmentsAreAdSegments || (hasAdMetadata && !isLiveSegment(line));
                if (newestSegmentStripped) {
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
        // Waiting only while the newest segment is blocked: earlier ones are already behind the player
        streamInfo.IsStrippingAdSegments = newestSegmentStripped;
        AdSegmentCache.forEach((value, key, map) => {
            if (value < Date.now() - 120000) {
                map.delete(key);
            }
        });
        return lines.join('\n');
    }
    function isLiveSegment(extinfLine) {
        return extinfLine.slice(extinfLine.indexOf(',') + 1).trim() === 'live';
    }
    // Segments of a media playlist: the line indexes of each #EXTINF and its URI, and its start time in milliseconds.
    function playlistSegments(lines) {
        const segments = [];
        let time = null;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                time = Date.parse(line.slice(25).trim());
                if (Number.isNaN(time)) time = null;
            } else if (line.startsWith('#EXTINF')) {
                let uriIndex = i + 1;
                while (uriIndex < lines.length && lines[uriIndex].startsWith('#') && !lines[uriIndex].startsWith('#EXTINF')) uriIndex++;
                if (uriIndex >= lines.length || !lines[uriIndex] || lines[uriIndex].startsWith('#')) continue;
                const duration = parseFloat(line.slice(8)) * 1000;
                segments.push({ extinfIndex: i, uriIndex, time, duration, live: isLiveSegment(line) });
                time = time !== null && duration > 0 ? time + duration : null;
                i = uriIndex;
            }
        }
        return segments;
    }
    // Puts the live segment with the same timestamp from a backup playlist in place of each ad segment.
    function spliceLiveSegments(textStr, baseUrl, backups, streamInfo) {
        const lines = textStr.replaceAll('\r', '').split('\n');
        const liveSegments = [];
        // The time of the newest segment of the viewers that are live right now: live video up to here exists
        let liveEdge = null;
        for (const backup of backups) {
            const backupLines = backup.split('\n');
            const backupSegments = playlistSegments(backupLines);
            for (const segment of backupSegments) {
                if (segment.live && segment.time !== null) {
                    liveSegments.push({ time: segment.time, extinf: backupLines[segment.extinfIndex], uri: backupLines[segment.uriIndex].trim() });
                }
            }
            const newest = backupSegments.at(-1);
            if (newest?.live && newest.time !== null && !(liveEdge >= newest.time)) liveEdge = newest.time;
        }
        const used = new Set();
        const segments = playlistSegments(lines);
        // The ad segments at the end of the playlist that are ahead of the live video, oldest first
        const ahead = [];
        for (const segment of segments) {
            if (segment.live && SimulatedAdsDepth == 0) {
                ahead.length = 0;
                continue;
            }
            const adUrl = resolvePlaylistUri(lines[segment.uriIndex], baseUrl);
            let replacement = adUrl && streamInfo.SplicedSegments.get(adUrl);
            if (!replacement && segment.time !== null) {
                const tolerance = Math.max(250, segment.duration / 2);
                let best = null;
                for (const live of liveSegments) {
                    const distance = Math.abs(live.time - segment.time);
                    if (distance <= tolerance && !used.has(live.uri) && (!best || distance < Math.abs(best.time - segment.time))) best = live;
                }
                replacement = best;
                if (replacement && adUrl) {
                    streamInfo.SplicedSegments.set(adUrl, replacement);
                    if (streamInfo.SplicedSegments.size > 256) {
                        streamInfo.SplicedSegments.delete(streamInfo.SplicedSegments.keys().next().value);
                    }
                }
            }
            if (replacement) {
                used.add(replacement.uri);
                lines[segment.extinfIndex] = replacement.extinf;
                lines[segment.uriIndex] = replacement.uri;
                ahead.length = 0;
            } else if (liveEdge !== null && segment.time > liveEdge) {
                ahead.push(segment);
            } else {
                ahead.length = 0;
            }
        }
        // A break can open with several ad segments at once (a preroll does), which puts its newest segments ahead
        // of the live stream. They are held back until their live video exists, as long as the player keeps at
        // least one segment and the live video is following closely; otherwise they stay listed and are blocked.
        if (ahead.length == segments.length) ahead.shift();
        if (ahead.length && ahead.at(-1) === segments.at(-1) && ahead.at(-1).time - liveEdge <= AheadOfLiveWait) {
            const firstHeld = segments.indexOf(ahead[0]);
            for (let i = segments[firstHeld - 1].uriIndex + 1; i < lines.length; i++) {
                if (!lines[i].startsWith('#EXT-X-DATERANGE')) lines[i] = '';
            }
        }
        // Low-latency prefetch lines announce this viewer's next segments, which are ads during the break
        return lines.filter(line => !line.startsWith('#EXT-X-TWITCH-PREFETCH:')).join('\n');
    }
    // The break's markers would make the player show Twitch's ad overlay over the live or blocked video.
    function removeAdMarkers(textStr) {
        return textStr.split('\n').filter(line => !(line.startsWith('#EXT-X-DATERANGE') &&
            /CLASS="twitch-(stitched-ad|ad-quartile|trigger)"/.test(line))).join('\n');
    }
    // The current media playlists of the backup and standby viewers that have the player's resolution.
    async function backupPlaylists(streamInfo, resolutionInfo, realFetch) {
        let timer;
        const deadline = new Promise(resolve => {
            timer = setTimeout(resolve, BackupPlaylistWait, null);
        });
        const standby = (StandbyViewers[streamInfo.ChannelName] ?? []).filter(viewer => viewer.EncodingsM3U8);
        const playlists = BackupPlayerTypes.map(playerType => backupPlaylist(streamInfo, playerType, resolutionInfo, realFetch))
            .concat(standby.map(viewer => viewerPlaylist(viewer, resolutionInfo, realFetch)));
        const results = await Promise.all(playlists.map(playlist => Promise.race([playlist.catch(() => null), deadline])));
        clearTimeout(timer);
        return results.filter(Boolean);
    }
    async function backupPlaylist(streamInfo, playerType, resolutionInfo, realFetch) {
        let backup = streamInfo.Backups.get(playerType);
        if (!backup) {
            backup = { EncodingsM3U8: null, Opening: null, RetryTime: 0 };
            streamInfo.Backups.set(playerType, backup);
        }
        if (!backup.EncodingsM3U8) {
            if (backup.RetryTime > Date.now()) return null;
            // Opening continues in the background when it takes longer than the player can wait
            backup.Opening ||= openBackup(streamInfo, playerType, realFetch).then(encodingsM3u8 => {
                backup.EncodingsM3U8 = encodingsM3u8;
            }).catch(() => {}).finally(() => {
                backup.Opening = null;
                if (!backup.EncodingsM3U8) backup.RetryTime = Date.now() + FailedBackupRetryDelay;
            });
            await backup.Opening;
            if (!backup.EncodingsM3U8) return null;
        }
        return viewerPlaylist(backup, resolutionInfo, realFetch);
    }
    // The current media playlist of an open viewer. A viewer whose playlist is gone loses its master playlist.
    async function viewerPlaylist(viewer, resolutionInfo, realFetch) {
        const encodingsM3u8 = viewer.EncodingsM3U8;
        const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, resolutionInfo, true);
        if (!streamM3u8Url) return null;
        const response = await fetchBackup(realFetch, streamM3u8Url);
        if (response.status != 200) {
            if (viewer.EncodingsM3U8 === encodingsM3u8) viewer.EncodingsM3U8 = null;
            return null;
        }
        // A viewer in an ad of its own is kept: a new viewer would start with a preroll that often lasts longer
        return absolutePlaylist(await response.text(), response.url || streamM3u8Url);
    }
    // The player's usher parameters without what belongs to its own viewer: token, playback session and ad context.
    function viewerUsherParams(search) {
        const url = new URL(search, 'https://usher.ttvnw.net/');
        for (const name of ['sig', 'token', 'play_session_id', 'p', 'acmb']) url.searchParams.delete(name);
        return url.search;
    }
    // Opens the channel as a new signed-out viewer and returns its master playlist. The worker requests the token
    // through the page; the page passes its own request for a standby viewer.
    async function openBackup(streamInfo, playerType, realFetch, request = gqlRequest) {
        const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, playerType, request);
        const accessToken = accessTokenResponse.status === 200 ? await accessTokenResponse.json() : null;
        // Embed tokens have been seen without the data wrapper
        const token = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken;
        if (!token) return null;
        const urlInfo = new URL('https://usher.ttvnw.net/api/' + (V2API ? 'v2/' : '') + 'channel/hls/' + streamInfo.ChannelName + '.m3u8' + viewerUsherParams(streamInfo.UsherParams));
        urlInfo.searchParams.set('sig', token.signature);
        urlInfo.searchParams.set('token', token.value);
        urlInfo.searchParams.set('play_session_id', randomDeviceId());
        urlInfo.searchParams.set('p', String(Math.floor(Math.random() * 10000000)));
        const candidate = parseBackupCandidate(playerType);
        if (candidate.hasPlatform) {
            urlInfo.searchParams.set('player_type', candidate.playerType);
        }
        const response = await fetchBackup(realFetch, urlInfo.href);
        return response.status === 200 ? absolutePlaylist(await response.text(), response.url || urlInfo.href) : null;
    }
    function getStreamUrlForResolution(encodingsM3u8, resolutionInfo, exactOnly) {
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
                            return matchedResolutionUrl;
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
        return exactOnly ? matchedResolutionUrl : closestResolutionUrl;
    }
    async function processM3U8(url, textStr, realFetch) {
        const streamInfo = StreamInfosByUrl[url];
        if (!streamInfo) {
            return textStr;
        }
        if (HasTriggeredPlayerReload) {
            HasTriggeredPlayerReload = false;
        }
        const haveAdTags = textStr.includes(AdSignifier) || SimulatedAdsDepth > 0;
        if (haveAdTags) {
            streamInfo.IsMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
            if (!streamInfo.IsShowingAd) {
                streamInfo.IsShowingAd = true;
                postMessage({
                    key: 'UpdateAdBlockBanner',
                    isMidroll: streamInfo.IsMidroll,
                    hasAds: streamInfo.IsShowingAd,
                    isStrippingAdSegments: false
                });
            }
            if (!streamInfo.IsMidroll) {
                const lines = textStr.replaceAll('\r', '').split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    const adSegmentUrl = line.startsWith('#EXTINF') && !isLiveSegment(line) ? segmentUrlAfter(lines, i, url) : null;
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
            // Variants without a resolution (audio only) have no matching backup, so their ads are stripped instead
            const currentResolution = streamInfo.Urls[url];
            const isHevc = currentResolution?.Codecs?.startsWith('hev') || currentResolution?.Codecs?.startsWith('hvc');
            if (((isHevc && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) && streamInfo.ModifiedM3U8 && !streamInfo.IsUsingModifiedM3U8) {
                streamInfo.IsUsingModifiedM3U8 = true;
                postMessage({
                    key: 'ReloadPlayer'
                });
            }
            if (currentResolution) {
                const backups = await backupPlaylists(streamInfo, currentResolution, realFetch);
                textStr = spliceLiveSegments(textStr, url, backups, streamInfo);
                const liveViewers = backups.filter(backup => playlistSegments(backup.split('\n')).some(segment => segment.live)).length;
                if (liveViewers > 0 && !streamInfo.UsingBackups) {
                    streamInfo.UsingBackups = true;
                    console.log(`Blocking${(streamInfo.IsMidroll ? ' midroll ' : ' ')}ads with live video from ${liveViewers} other viewer(s)`);
                }
            }
            // TODO: Improve hevc stripping. It should always strip when there is a codec mismatch (both ways)
            const stripHevc = isHevc && streamInfo.ModifiedM3U8;
            if (IsAdStrippingEnabled || stripHevc) {
                textStr = stripAdSegments(textStr, stripHevc, streamInfo, url);
            }
            textStr = removeAdMarkers(textStr);
        } else if (streamInfo.IsShowingAd) {
            console.log('Finished blocking ads');
            streamInfo.IsShowingAd = false;
            streamInfo.RequestedAds.clear();
            streamInfo.IsStrippingAdSegments = false;
            streamInfo.NumStrippedAdSegments = 0;
            streamInfo.UsingBackups = false;
            // The player stayed on its own stream, so only a switch to the modified master needs a reload
            if (streamInfo.IsUsingModifiedM3U8) {
                streamInfo.IsUsingModifiedM3U8 = false;
                postMessage({
                    key: 'ReloadPlayer'
                });
            }
        }
        if (!haveAdTags && IsAdStrippingEnabled) {
            textStr = stripAdSegments(textStr, false, streamInfo, url);
        }
        postMessage({
            key: 'UpdateAdBlockBanner',
            isMidroll: streamInfo.IsMidroll,
            hasAds: streamInfo.IsShowingAd,
            isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
            numStrippedAdSegments: streamInfo.NumStrippedAdSegments
        });
        return textStr;
    }
    function parseAttributes(str) {
        return Object.fromEntries(
            str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
            .filter(Boolean)
            .map(x => {
                const idx = x.indexOf('=');
                const key = x.substring(0, idx);
                const value = x.substring(idx + 1);
                const num = Number(value);
                return [key, Number.isNaN(num) ? value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value : num];
            }));
    }
    function getAccessToken(channelName, candidate, request) {
        const { playerType, platform } = parseBackupCandidate(candidate);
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
        return request(body, BackupTokensSignedOut);
    }
    function randomDeviceId() {
        const characters = 'abcdefghijklmnopqrstuvwxyz0123456789';
        let id = '';
        for (let i = 0; i < 32; i++) {
            id += characters.charAt(Math.floor(Math.random() * characters.length));
        }
        return id;
    }
    function gqlRequestOptions(body, signedOut) {
        GQLDeviceID ||= randomDeviceId();
        let headers = {
            'Client-ID': ClientID,
            'X-Device-Id': GQLDeviceID,
            'Authorization': AuthorizationHeader,
            ...(ClientIntegrityHeader && {'Client-Integrity': ClientIntegrityHeader}),
            ...(ClientVersion && {'Client-Version': ClientVersion}),
            ...(ClientSession && {'Client-Session-Id': ClientSession})
        };
        if (signedOut) {
            // What a new signed-out viewer sends: no login, integrity token or session, and a device ID of its own.
            // The page sends this cross-origin without cookies, so leaving out the headers is enough.
            headers = {
                'Client-ID': ClientID,
                'X-Device-Id': randomDeviceId(),
                ...(ClientVersion && {'Client-Version': ClientVersion})
            };
        }
        return { method: 'POST', body: JSON.stringify(body), headers };
    }
    // The worker's GraphQL requests go through the page, which Twitch accepts them from.
    function gqlRequest(body, signedOut) {
        return new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).substring(2, 15);
            const fetchRequest = {
                id: requestId,
                url: 'https://gql.twitch.tv/gql',
                options: gqlRequestOptions(body, signedOut)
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
    let playerForMonitoringBuffering = null;
    const playerBufferState = {
        channelName: null,
        hasStreamStarted: false,
        position: 0,
        bufferedPosition: 0,
        bufferDuration: 0,
        numSame: 0,
        lastFixTime: 0,
        isLive: true
    };
    function monitorPlayerBuffering() {
        if (playerForMonitoringBuffering) {
            try {
                const player = playerForMonitoringBuffering.player;
                const state = playerForMonitoringBuffering.state;
                if (!player.core) {
                    playerForMonitoringBuffering = null;
                } else if (state.props?.content?.type === 'live' && !player.isPaused() && !player.getHTMLVideoElement()?.ended && playerBufferState.lastFixTime <= Date.now() - PlayerBufferingMinRepeatDelay && !isActivelyStrippingAds) {
                    const m3u8Url = player.core?.state?.path;
                    if (m3u8Url) {
                      const fileName = new URL(m3u8Url).pathname.split('/').pop();
                      if (fileName?.endsWith('.m3u8')) {
                          const channelName = fileName.slice(0, -5);
                          if (playerBufferState.channelName != channelName) {
                              playerBufferState.channelName = channelName;
                              playerBufferState.hasStreamStarted = false;
                              playerBufferState.numSame = 0;
                              //console.log('Channel changed to ' + channelName);
                          }
                      }
                    }
                    if (player.getState() === 'Playing') {
                        playerBufferState.hasStreamStarted = true;
                    }
                    const position = player.core?.state?.position;
                    const bufferedPosition = player.core?.state?.bufferedPosition;
                    const bufferDuration = player.getBufferDuration();
                    if (position !== undefined && bufferedPosition !== undefined) {
                        //console.log('position:' + position + ' bufferDuration:' + bufferDuration + ' bufferPosition:' + bufferedPosition + ' state: ' + player.core?.state?.state + ' started: ' + playerBufferState.hasStreamStarted);
                        // NOTE: This could be improved. It currently lets the player fully eat the full buffer before it triggers pause/play
                        if (playerBufferState.hasStreamStarted &&
                            (!PlayerBufferingPrerollCheckEnabled || position > PlayerBufferingPrerollCheckOffset) &&
                            (playerBufferState.position == position || bufferDuration < PlayerBufferingDangerZone)  &&
                            playerBufferState.bufferedPosition == bufferedPosition &&
                            playerBufferState.bufferDuration >= bufferDuration &&
                            (position != 0 || bufferedPosition != 0 || bufferDuration != 0)
                        ) {
                            playerBufferState.numSame++;
                            if (playerBufferState.numSame == PlayerBufferingSameStateCount) {
                                console.log('Attempt to fix buffering position:' + playerBufferState.position + ' bufferedPosition:' + playerBufferState.bufferedPosition + ' bufferDuration:' + playerBufferState.bufferDuration);
                                const isPausePlay = !PlayerBufferingDoPlayerReload;
                                const isReload = PlayerBufferingDoPlayerReload;
                                doTwitchPlayerTask(isPausePlay, isReload);
                                playerBufferState.lastFixTime = Date.now();
                                playerBufferState.numSame = 0;
                            }
                        } else {
                            playerBufferState.numSame = 0;
                        }
                        playerBufferState.position = position;
                        playerBufferState.bufferedPosition = bufferedPosition;
                        playerBufferState.bufferDuration = bufferDuration;
                    } else {
                        playerBufferState.numSame = 0;
                    }
                }
            } catch (err) {
                console.error('error when monitoring player for buffering: ' + err);
                playerForMonitoringBuffering = null;
            }
        }
        if (!playerForMonitoringBuffering) {
            const playerAndState = getPlayerAndState();
            if (playerAndState && playerAndState.player && playerAndState.state) {
                playerForMonitoringBuffering = {
                    player: playerAndState.player,
                    state: playerAndState.state
                };
            }
        }
        const isLive = playerForMonitoringBuffering?.state?.props?.content?.type === 'live';
        if (playerBufferState.isLive && !isLive) {
            updateAdblockBanner({
                hasAds: false
            });
        }
        playerBufferState.isLive = isLive;
        setTimeout(monitorPlayerBuffering, PlayerBufferingDelay);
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
                isActivelyStrippingAds = data.isStrippingAdSegments;
                // While live video plays through the break there is nothing to tell the viewer
                adBlockDiv.P.textContent = 'Ads blocked - waiting for ad-free video';
                adBlockDiv.style.display = data.hasAds && data.isStrippingAdSegments && playerBufferState.isLive ? 'block' : 'none';
            }
        }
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
    function doTwitchPlayerTask(isPausePlay, isReload) {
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
        playerBufferState.lastFixTime = Date.now();
        playerBufferState.numSame = 0;
        if (isPausePlay) {
            player.pause();
            player.play();
            return;
        }
        if (isReload) {
            if (localStorageHookFailed) preparePlayerPreferences(player);
            console.log('Reloading Twitch player');
            playerState.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
            postTwitchWorkerMessage('TriggeredPlayerReload');
            player.play();
            return;
        }
    }
    window.reloadTwitchPlayer = () => {
        doTwitchPlayerTask(false, true);
    };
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
    const standbyStorageKey = 'twitchAdSolutionsStandby';
    const standbyRetryTimes = new Map();// Channel name -> when to try a channel that did not open again
    const standbySent = new Map();// Channel name -> the viewers the workers of this page were last given
    let standbyWatching = null;// The channel the player opened last
    let standbyRenewing = false;
    // Every tab shares the standby viewers through localStorage: { UsherParams, V2API, Viewers }, where UsherParams
    // and V2API are those of the last player that loaded.
    function readStandby() {
        const standby = { UsherParams: null, V2API: false, Viewers: {} };
        try {
            const stored = JSON.parse(localStorage.getItem(standbyStorageKey));
            const oldest = Date.now() - StandbyMaxAge;
            for (const [channel, viewers] of Object.entries(stored.Viewers)) {
                const usable = viewers.filter(viewer => typeof viewer?.EncodingsM3U8 === 'string' && viewer.Opened > oldest);
                if (usable.length) standby.Viewers[channel] = usable;
            }
            if (typeof stored.UsherParams === 'string') standby.UsherParams = stored.UsherParams;
            standby.V2API = stored.V2API === true;
        } catch {
            standby.Viewers = {};
        }
        return standby;
    }
    function writeStandby(standby) {
        try {
            localStorage.setItem(standbyStorageKey, JSON.stringify(standby));
        } catch {}
    }
    function isTabVisible() {
        try {
            // document.visibilityState itself always answers 'visible', for the player
            return Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get.call(document) === 'visible';
        } catch {
            return true;
        }
    }
    // The watched channel, then the live channels linked in the sidebar and in the stream cards in view.
    function standbyChannels() {
        const channels = standbyWatching ? [standbyWatching] : [];
        if (!isTabVisible()) return channels;
        for (const link of document.querySelectorAll('a[data-test-selector$="-channel"], a[data-a-target="preview-card-image-link"]')) {
            const channel = /^\/(\w+)$/.exec(link.getAttribute('href') ?? '')?.[1].toLowerCase();
            const box = link.getBoundingClientRect();
            const inView = box.bottom > 0 && box.top < window.innerHeight;
            if (channel && inView && !channels.includes(channel) && !link.querySelector('.side-nav-card__avatar--offline')) {
                channels.push(channel);
            }
        }
        return channels.slice(0, StandbyChannels);
    }
    function pageGqlRequest(body, signedOut) {
        return window.realFetch('https://gql.twitch.tv/gql', gqlRequestOptions(body, signedOut));
    }
    function sendStandbyViewers(viewers) {
        const changed = {};
        for (const channel of new Set([...Object.keys(viewers), ...standbySent.keys()])) {
            const opened = (viewers[channel] ?? []).map(viewer => viewer.Opened).join();
            if (opened === (standbySent.get(channel) ?? '')) continue;
            changed[channel] = viewers[channel] ?? [];
            if (opened) standbySent.set(channel, opened);
            else standbySent.delete(channel);
        }
        if (Object.keys(changed).length) postTwitchWorkerMessage('StandbyViewers', changed);
    }
    // Opens a standby viewer and returns its master playlist. A viewer's preroll starts with its first media playlist,
    // so one is requested now: the preroll is over by the time the player needs the viewer.
    async function openStandbyViewer(channelName, usherParams) {
        const encodingsM3u8 = await openBackup({ ChannelName: channelName, UsherParams: usherParams }, 'site', window.realFetch, pageGqlRequest);
        const mediaUrl = encodingsM3u8?.split('\n').find(line => line && !line.startsWith('#'));
        return mediaUrl && (await fetchBackup(window.realFetch, mediaUrl)).status === 200 ? encodingsM3u8 : null;
    }
    // Opens the next standby viewer of each channel that is due, a few channels at a time.
    async function renewStandbyViewers() {
        if (standbyRenewing) return;
        standbyRenewing = true;
        try {
            let standby = readStandby();
            if (!standby.UsherParams) return;// No player has loaded in this browser yet
            const now = Date.now();
            const due = standbyChannels().filter(channel => !(standby.Viewers[channel]?.at(-1).Opened > now - StandbyRenewDelay)
                && !(standbyRetryTimes.get(channel) > now)).slice(0, 3);
            V2API = standby.V2API;
            const opened = await Promise.all(due.map(channel => openStandbyViewer(channel, standby.UsherParams).catch(() => null)));
            // Other tabs write to the same store, so it is read again after the requests
            standby = readStandby();
            due.forEach((channel, index) => {
                if (opened[index]) {
                    (standby.Viewers[channel] ??= []).push({ Opened: Date.now(), EncodingsM3U8: opened[index] });
                } else {
                    standbyRetryTimes.set(channel, Date.now() + StandbyRenewDelay);
                }
            });
            if (due.length) writeStandby(standby);
            sendStandbyViewers(standby.Viewers);
        } finally {
            standbyRenewing = false;
        }
    }
    function watchStandbyViewers() {
        setTimeout(() => renewStandbyViewers().finally(watchStandbyViewers), StandbyCheckDelay);
    }
    function playerOpenedStream(stream) {
        standbyWatching = stream.channel;
        const standby = readStandby();
        if (standby.UsherParams !== stream.usherParams || standby.V2API !== stream.v2) {
            standby.UsherParams = stream.usherParams;
            standby.V2API = stream.v2;
            writeStandby(standby);
        }
        renewStandbyViewers();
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
            if (deviceId !== null && deviceId !== GQLDeviceID) {
                postTwitchWorkerMessage('UpdateDeviceId', GQLDeviceID = deviceId);
            }
            const version = headers.get('client-version');
            if (version !== null && version !== ClientVersion) {
                postTwitchWorkerMessage('UpdateClientVersion', ClientVersion = version);
            }
            const session = headers.get('client-session-id');
            if (session !== null && session !== ClientSession) {
                postTwitchWorkerMessage('UpdateClientSession', ClientSession = session);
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
                if (ForceAccessTokenPlayerType && typeof playerType === 'string' && playerType && playerType !== ForceAccessTokenPlayerType) {
                    operation.variables.playerType = ForceAccessTokenPlayerType;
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
            const isChrome = typeof chrome !== 'undefined';
            const videos = document.getElementsByTagName('video');
            if (videos.length > 0) {
                if (hidden.apply(document) === true || (webkitHidden && webkitHidden.apply(document) === true)) {
                    wasVideoPlaying = !videos[0].paused && !videos[0].ended;
                } else {
                    if (!playerBufferState.hasStreamStarted) {
                        //console.log('Tab focused. Stream should be active');
                        playerBufferState.hasStreamStarted = true;
                    }
                    if (isChrome && wasVideoPlaying && !videos[0].ended && videos[0].paused && videos[0].muted) {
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
    declareOptions(window);
    hookWindowWorker();
    hookFetch();
    if (PlayerBufferingFix) {
        monitorPlayerBuffering();
    }
    watchStandbyViewers();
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
