const assert = require('node:assert/strict');
const { loadScript, loadWorker, outcome } = require('./browser.cjs');

const host = 'https://cdn.invalid';
const masterUrl = 'https://usher.ttvnw.net/api/channel/hls/test.m3u8?ticket=fixture';
const mediaUrl = host + '/quality.m3u8';
const gqlUrl = 'https://gql.twitch.tv/gql';
const plainMedia = '#EXTM3U\n#EXTINF:1,live\n' + host + '/live.ts\n';
const adMedia = '#EXTM3U\n#EXT-X-DATERANGE:ID="stitched-ad",X-TV-TWITCH-AD-URL="https://tracking.invalid/ad",X-TV-TWITCH-AD-CLICK-TRACKING-URL="https://tracking.invalid/click"\n#EXTINF:1,live\n' + host + '/live.ts\n';

function json(value) { return JSON.stringify(value); }

// A media playlist of [second, title, uri] segments, two seconds each, as Twitch sends them: every segment has
// its time, ad segments are not titled 'live' and a break brings the stitched-ad marker.
function timedMedia(segments, { marker = segments.some(([, title]) => title !== 'live') } = {}) {
    return '#EXTM3U\n'
        + (marker ? '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-12T16:00:00.000Z",X-TV-TWITCH-AD-URL="https://tracking.invalid/ad"\n' : '')
        + segments.map(([second, title, uri]) => '#EXT-X-PROGRAM-DATE-TIME:2026-12-12T16:00:' + String(second).padStart(2, '0') + '.000Z\n#EXTINF:2.000,' + title + '\n' + uri + '\n').join('');
}

function masterPlaylist(uri, { codecs = true } = {}) {
    return '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="FIXTURE",VALUE="ok"\n'
        + '#EXT-X-TWITCH-INFO:SERVER-TIME="20.0"\n'
        + '#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=640x360'
        + (codecs ? ',CODECS="avc1.42e01e"' : '')
        + '\n' + uri + '\n';
}

function fixture(context, url, body, init = {}) {
    context.run(`route(${json(url)}, ${json(body)}, ${json(init)})`);
}

async function playback(source, path) {
    const page = loadScript(source, path);
    const worker = loadWorker(page);
    fixture(worker, masterUrl, masterPlaylist(mediaUrl));
    fixture(worker, mediaUrl, plainMedia);
    const result = await outcome(worker.run(`fetch(${json(masterUrl)})`));
    assert.equal(result.state, 'fulfilled', 'healthy master playlist settles');
    assert.equal(result.value.status, 200);
    assert.match(await result.value.text(), /#EXT-X-STREAM-INF/);
    return { page, worker };
}

function setBackupTypes(worker, types) {
    worker.run(`
        if (typeof BackupPlayerTypes !== 'undefined') {
            BackupPlayerTypes = ${json(types)};
        } else OPT_BACKUP_PLAYER_TYPES = ${json(types)};
    `);
}

function tokenResponse(signature) {
    return `graphQLResponse = {status: 200, body: JSON.stringify({data: {
        streamPlaybackAccessToken: {signature: ${json(signature)}, value: ${json(signature)}}
    }})};`;
}

const standbyKey = 'twitchAdSolutionsStandby';

// Lets the page's pending requests and the timers they set finish.
async function settle() {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
}

// A page whose player has loaded once, which links to the given channel paths, and where every channel opens.
function standbyPage(source, path, links) {
    const page = loadScript(source, path);
    page.run(`new Worker('blob:https://www.twitch.tv/player-fixture');
        AuthorizationHeader = 'OAuth fixture-login';
        window.innerHeight = 800;
        document.querySelectorAll = () => ${json(links)}.map(([href, top]) => ({
            getAttribute: () => href, querySelector: () => null, getBoundingClientRect: () => ({top, bottom: top + 40})
        }));
        route(${json(gqlUrl)}, JSON.stringify({data: {streamPlaybackAccessToken: {signature: 'standby', value: 'standby'}}}));`);
    for (const [href] of links) {
        const channel = href.slice(1);
        fixture(page, 'https://usher.ttvnw.net/api/channel/hls/' + channel + '.m3u8?allow_source=true&sig=standby&token=standby',
            masterPlaylist(host + '/' + channel + '.m3u8'));
        fixture(page, host + '/' + channel + '.m3u8', plainMedia);
    }
    return page;
}

function playerOpens(page, channel) {
    page.run(`capturedWorkers[0].emit('message', {key: 'PlayerStream', value: {channel: ${json(channel)}, usherParams: '?allow_source=true', v2: false}})`);
}

const cases = [
    {
        name: 'requests backup streams as a signed-out viewer on the requested platform',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`AuthorizationHeader = 'OAuth fixture-login'; ClientIntegrityHeader = 'fixture-integrity';
                ${tokenResponse('signed-out')}`);
            setBackupTypes(worker, ['site-IOS']);
            fixture(worker, `${masterUrl}&sig=signed-out&token=signed-out&player_type=site`, masterPlaylist(host + '/backup.m3u8'));
            fixture(worker, host + '/backup.m3u8', timedMedia([[0, 'live', host + '/backup.ts']]));
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon', host + '/main-ad.ts']]));
            const swapped = await worker.run(`fetch(${json(mediaUrl)})`);
            assert.match(await swapped.text(), /backup\.ts/, 'the ad-free backup stream replaces the ad');
            const request = worker.evaluate("workerMessages.find(m => m.key === 'FetchRequest').value");
            const variables = JSON.parse(request.options.body).variables;
            assert.deepEqual([variables.playerType, variables.platform], ['site', 'ios']);
            const headers = Object.keys(request.options.headers).map(name => name.toLowerCase());
            assert.ok(!headers.includes('authorization'), 'the backup token is not tied to the login');
            assert.ok(!headers.includes('client-integrity'));
            assert.ok(request.options.headers['X-Device-Id'], 'a signed-out viewer still sends a device ID');
        },
    },
    {
        name: 'strips ads from a variant without a resolution',
        async run(source, path) {
            const page = loadScript(source, path);
            const worker = loadWorker(page);
            const audioUrl = host + '/audio.m3u8';
            fixture(worker, masterUrl, masterPlaylist(mediaUrl) + '#EXT-X-STREAM-INF:BANDWIDTH=50000,CODECS="mp4a.40.2"\n' + audioUrl + '\n');
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(masterUrl)})`);
            const segment = host + '/audio-ad.ts';
            fixture(worker, segment, 'advert audio');
            fixture(worker, audioUrl, adMedia.replace('#EXTINF:1,live\n' + host + '/live.ts', '#EXTINF:1,Amazon\n' + segment));
            await worker.run(`fetch(${json(audioUrl)})`);
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), true, 'audio-only playback does not let ads through');
            assert.notEqual(await (await worker.run(`fetch(${json(segment)})`)).text(), 'advert audio');
        },
    },
    {
        name: 'settles the playlist when a backup stream request hangs',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(tokenResponse('hangs'));
            setBackupTypes(worker, ['fixture']);
            fixture(worker, `${masterUrl}&sig=hangs&token=hangs`, '', { hang: true });
            fixture(worker, mediaUrl, adMedia);
            const request = worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal((await outcome(request)).state, 'pending', 'fixture is waiting for the backup stream');
            worker.run('advance(8000)');
            assert.equal((await outcome(request)).state, 'fulfilled', 'a stuck backup request does not stall playback');
        },
    },
    {
        name: 'waits before retrying a backup player type that failed',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`graphQLResponse = {status: 503, body: '{}'};`);
            setBackupTypes(worker, ['fixture']);
            fixture(worker, mediaUrl, adMedia);
            const requests = () => worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest').length");
            await worker.run(`fetch(${json(mediaUrl)})`);
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(requests(), 1, 'a failed player type is not requested on every playlist');
            worker.run('advance(15000)');
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(requests(), 2, 'the player type is tried again later in the same break');
        },
    },
    {
        name: 'keeps a backup viewer through an ad of its own and uses its live video afterwards',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(tokenResponse('with-ads'));
            setBackupTypes(worker, ['site']);
            fixture(worker, `${masterUrl}&sig=with-ads&token=with-ads`, masterPlaylist(host + '/backup.m3u8'));
            fixture(worker, host + '/backup.m3u8', timedMedia([[0, 'Amazon|2', host + '/backup-ad-0.ts'], [2, 'Amazon|2', host + '/backup-ad-2.ts']]));
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon|1', host + '/main-ad-0.ts'], [2, 'Amazon|1', host + '/main-ad-2.ts']]));
            for (const segment of ['backup-ad-0.ts', 'backup-ad-2.ts', 'main-ad-0.ts', 'main-ad-2.ts']) fixture(worker, host + '/' + segment, 'advert');
            const viewersOpened = () => worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest').length");
            const playedSegments = async () => {
                const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
                const segments = playlist.split('\n').filter(line => line.endsWith('.ts'));
                return { segments, bodies: await Promise.all(segments.map(async segment => (await worker.run(`fetch(${json(segment)})`)).text())) };
            };
            assert.ok(!(await playedSegments()).bodies.includes('advert'), 'neither viewer\'s ad is played');
            assert.equal(viewersOpened(), 1);
            fixture(worker, host + '/backup.m3u8', timedMedia([[2, 'Amazon|2', host + '/backup-ad-2.ts'], [4, 'live', host + '/backup-4.ts']]));
            fixture(worker, mediaUrl, timedMedia([[2, 'Amazon|1', host + '/main-ad-2.ts'], [4, 'Amazon|1', host + '/main-ad-4.ts']]));
            fixture(worker, host + '/main-ad-4.ts', 'advert');
            fixture(worker, host + '/backup-4.ts', 'live video');
            worker.run('advance(2000)');
            const after = await playedSegments();
            assert.ok(after.segments.includes(host + '/backup-4.ts'), 'the same viewer\'s live video plays once its ad ends');
            assert.ok(!after.bodies.includes('advert'));
            assert.equal(viewersOpened(), 1, 'no new viewer, which would start with a preroll of its own');
        },
    },
    {
        name: 'plays the live video of another viewer in place of each ad segment',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(tokenResponse('viewer'));
            setBackupTypes(worker, ['site']);
            fixture(worker, `${masterUrl}&sig=viewer&token=viewer`, masterPlaylist(host + '/viewer.m3u8'));
            fixture(worker, host + '/viewer.m3u8', timedMedia([[0, 'live', host + '/viewer-0.ts'], [2, 'live', host + '/viewer-2.ts'], [4, 'live', host + '/viewer-4.ts']]));
            for (const segment of ['main-ad-2.ts', 'main-ad-4.ts']) fixture(worker, host + '/' + segment, 'advert');
            fixture(worker, host + '/viewer-2.ts', 'live video');
            fixture(worker, mediaUrl, timedMedia([[0, 'live', host + '/main-0.ts'], [2, 'Amazon|1', host + '/main-ad-2.ts'], [4, 'Amazon|1', host + '/main-ad-4.ts']])
                + '#EXT-X-TWITCH-PREFETCH:' + host + '/main-ad-6.ts\n');
            const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            const segments = playlist.split('\n').filter(line => line.endsWith('.ts'));
            assert.deepEqual(segments, [host + '/main-0.ts', host + '/viewer-2.ts', host + '/viewer-4.ts'], 'the player keeps its own live segment and gets live video for the ad time');
            assert.ok(!playlist.includes('stitched'), 'no ad marker is left to show the ad overlay');
            assert.ok(!playlist.includes('PREFETCH'), 'the player does not prefetch its own next ad segment');
            assert.equal(await (await worker.run(`fetch(${json(host + '/viewer-2.ts')})`)).text(), 'live video');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), false, 'nothing is waiting');
            fixture(worker, mediaUrl, timedMedia([[6, 'live', host + '/main-6.ts']]));
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.ok(!worker.evaluate('workerMessages').some(message => message.key === 'ReloadPlayer'), 'the player stays on its stream after the break');
        },
    },
    {
        name: 'blocks ad segments that no other viewer has live video for',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(tokenResponse('partial'));
            setBackupTypes(worker, ['site']);
            fixture(worker, `${masterUrl}&sig=partial&token=partial`, masterPlaylist(host + '/partial.m3u8'));
            fixture(worker, host + '/partial.m3u8', timedMedia([[0, 'live', host + '/viewer-0.ts'], [2, 'Amazon|2', host + '/viewer-ad-2.ts']]));
            fixture(worker, host + '/main-ad-2.ts', 'advert');
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon|1', host + '/main-ad-0.ts'], [2, 'Amazon|1', host + '/main-ad-2.ts']]));
            const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            assert.ok(playlist.includes(host + '/viewer-0.ts'), 'covered ad time gets live video');
            assert.notEqual(await (await worker.run(`fetch(${json(host + '/main-ad-2.ts')})`)).text(), 'advert', 'uncovered ad time stays blocked');
            assert.ok(!playlist.includes('viewer-ad-2.ts'), 'the other viewer\'s ad is not used');
            assert.ok(!playlist.includes('stitched'), 'no ad marker reaches the player, which would show Twitch\'s ad overlay');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), true, 'the newest segment is blocked, so the player is waiting');
        },
    },
    {
        name: 'opens each backup as a separate viewer',
        only: 'vaft',
        async run(source, path) {
            const page = loadScript(source, path);
            const worker = loadWorker(page);
            const playerMaster = masterUrl + '&play_session_id=player-session&p=1&acmb=player-context';
            fixture(worker, playerMaster, masterPlaylist(mediaUrl));
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(playerMaster)})`);
            worker.run(tokenResponse('separate'));
            setBackupTypes(worker, ['site', 'popout']);
            fixture(worker, `${masterUrl}&sig=separate&token=separate`, masterPlaylist(host + '/separate.m3u8'));
            fixture(worker, host + '/separate.m3u8', timedMedia([[0, 'live', host + '/viewer-0.ts']]));
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon|1', host + '/main-ad-0.ts']]));
            await worker.run(`fetch(${json(mediaUrl)})`);
            const usher = worker.evaluate('requests').map(request => new URL(request.url)).filter(url => url.searchParams.get('sig') === 'separate');
            assert.equal(usher.length, 2);
            for (const url of usher) {
                assert.notEqual(url.searchParams.get('play_session_id'), 'player-session', 'not the player\'s playback session');
                assert.equal(url.searchParams.get('acmb'), null, 'not the player\'s ad context');
            }
            assert.notEqual(usher[0].searchParams.get('play_session_id'), usher[1].searchParams.get('play_session_id'));
            const devices = worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest')").map(m => m.value.options.headers['X-Device-Id']);
            assert.equal(new Set(devices).size, 2, 'each backup viewer has its own device ID');
        },
    },
    {
        name: 'keeps blocking ads on the backup stream until the player reloads',
        only: 'video-swap-new',
        async run(source, path) {
            const { worker } = await playback(source, path);
            const backupUrl = host + '/backup.m3u8';
            worker.run(tokenResponse('moving-off'));
            setBackupTypes(worker, ['fixture']);
            fixture(worker, `${masterUrl}&sig=moving-off&token=moving-off`, masterPlaylist(backupUrl));
            fixture(worker, backupUrl, plainMedia.replace('live.ts', 'backup.ts'));
            fixture(worker, mediaUrl, adMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            await worker.run(`fetch(${json(masterUrl)})`);
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(backupUrl)})`);
            assert.ok(worker.evaluate("workerMessages.some(m => m.key === 'UboReloadPlayer')"), 'fixture left the backup stream');
            const segment = host + '/backup-ad.ts';
            fixture(worker, segment, 'advert');
            fixture(worker, backupUrl, adMedia.replace('#EXTINF:1,live\n' + host + '/live.ts', '#EXTINF:1,Amazon\n' + segment));
            await worker.run(`fetch(${json(backupUrl)})`);
            assert.notEqual(await (await worker.run(`fetch(${json(segment)})`)).text(), 'advert', 'the player has not reloaded yet');
            fixture(worker, backupUrl, plainMedia.replace('live.ts', 'backup.ts'));
            await worker.run(`fetch(${json(masterUrl)})`);
            assert.equal(worker.run(`StreamInfosByUrl[${json(backupUrl)}]`), undefined, 'the reload retires the backup stream');
        },
    },
    {
        name: 'settles the playlist when the main stream check hangs',
        only: 'video-swap-new',
        async run(source, path) {
            const { worker } = await playback(source, path);
            const backupUrl = host + '/backup.m3u8';
            worker.run(tokenResponse('main-hangs'));
            setBackupTypes(worker, ['fixture']);
            fixture(worker, `${masterUrl}&sig=main-hangs&token=main-hangs`, masterPlaylist(backupUrl));
            fixture(worker, backupUrl, plainMedia.replace('live.ts', 'backup.ts'));
            fixture(worker, mediaUrl, adMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            fixture(worker, mediaUrl, '', { hang: true });
            const request = worker.run(`fetch(${json(backupUrl)})`);
            assert.equal((await outcome(request)).state, 'pending', 'fixture is waiting for the main stream');
            worker.run('advance(8000)');
            assert.equal((await outcome(request)).state, 'fulfilled', 'a stuck main stream check does not stall playback');
        },
    },
    {
        name: 'starts the worker when page values contain quotes',
        async run(source, path) {
            const page = loadScript(source, path);
            const value = "OAuth it's\n\"quoted\"";
            page.run(`AuthorizationHeader = ${json(value)}; ClientIntegrityHeader = ${json(value)};`);
            const worker = loadWorker(page);
            assert.equal(worker.run('AuthorizationHeader'), value);
            assert.equal(worker.run('ClientIntegrityHeader'), value);
        },
    },
    {
        name: 'recovers a backup during the same ad break',
        only: 'video-swap-new',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`OPT_BACKUP_PLAYER_TYPES = ['embed']; graphQLResponse = {status: 503, body: '{}'};`);
            fixture(worker, mediaUrl, adMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            worker.run(`graphQLResponse = {status: 200, body: JSON.stringify({data: {
                streamPlaybackAccessToken: {signature: 'retry', value: 'retry'}
            }})};`);
            fixture(worker, `${masterUrl}&sig=retry&token=retry`, masterPlaylist(host + '/backup.m3u8'));
            fixture(worker, host + '/backup.m3u8', plainMedia.replace('live.ts', 'backup.ts'));
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest').length"), 1,
                'failed backups have a cooldown rather than being probed on every playlist');
            worker.run('advance(5000)');
            const recovered = await worker.run(`fetch(${json(mediaUrl)})`);
            assert.match(await recovered.text(), /backup\.ts/, 'a recovered backup is used without waiting for the break to end');
        },
    },
    {
        name: 'does not strip live segments because of an ad marker alone',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`if (typeof BackupPlayerTypes !== 'undefined') BackupPlayerTypes = [];
                if (typeof OPT_BACKUP_PLAYER_TYPES !== 'undefined') OPT_BACKUP_PLAYER_TYPES = [];`);
            fixture(worker, mediaUrl, adMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), false,
                'live video keeps buffering recovery enabled even with retained ad metadata');
        },
    },
    {
        name: 'blocks relative ad segments and releases URLs that become live',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`if (typeof BackupPlayerTypes !== 'undefined') BackupPlayerTypes = [];
                if (typeof OPT_BACKUP_PLAYER_TYPES !== 'undefined') OPT_BACKUP_PLAYER_TYPES = [];`);
            const segment = host + '/changing.ts';
            fixture(worker, segment, 'real segment bytes');
            const advert = adMedia.replace('#EXTINF:1,live\n' + host + '/live.ts',
                '#EXTINF:1,Amazon\n#EXT-X-PROGRAM-DATE-TIME:2026-12-06T00:00:00Z\n./changing.ts');
            fixture(worker, mediaUrl, advert);
            await worker.run(`fetch(${json(mediaUrl)})`);
            const blocked = await worker.run(`fetch(${json(segment)})`);
            assert.notEqual(await blocked.text(), 'real segment bytes', 'absolute fetch of a relative ad URI is blocked');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), true);
            const banner = worker.evaluate("workerMessages.filter(m => m.key === 'UpdateAdBlockBanner' || m.key === 'UboUpdateAdBanner').at(-1)");
            assert.equal(banner.hasAds, true, 'stripping without a backup still displays the waiting banner');
            fixture(worker, mediaUrl, plainMedia.replace(host + '/live.ts', './changing.ts'));
            await worker.run(`fetch(${json(mediaUrl)})`);
            const live = await worker.run(`fetch(${json(segment)})`);
            assert.equal(await live.text(), 'real segment bytes', 'a clean playlist releases the old ad cache entry');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), false);
        },
    },
    {
        name: 'releases an absolute ad URL when the playlist becomes live',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`if (typeof BackupPlayerTypes !== 'undefined') BackupPlayerTypes = [];
                if (typeof OPT_BACKUP_PLAYER_TYPES !== 'undefined') OPT_BACKUP_PLAYER_TYPES = [];`);
            const segment = host + '/live.ts';
            fixture(worker, segment, 'live video bytes');
            fixture(worker, mediaUrl, adMedia.replace('#EXTINF:1,live', '#EXTINF:1,Amazon'));
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.notEqual(await (await worker.run(`fetch(${json(segment)})`)).text(), 'live video bytes');
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(await (await worker.run(`fetch(${json(segment)})`)).text(), 'live video bytes',
                'a clean playlist releases a previously blocked URL before its cache TTL');
        },
    },
    {
        name: 'reports waiting when ad segments are blocked without a backup',
        only: 'video-swap-new',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run('OPT_BACKUP_PLAYER_TYPES = [];');
            fixture(worker, mediaUrl, adMedia.replace('#EXTINF:1,live', '#EXTINF:1,Amazon'));
            await worker.run(`fetch(${json(mediaUrl)})`);
            const banner = worker.evaluate("workerMessages.filter(m => m.key === 'UboUpdateAdBanner').at(-1)");
            assert.equal(banner.hasAds, true, 'the banner remains visible while playback waits');
            assert.equal(banner.isStrippingAdSegments, true, 'the banner explains the wait');
        },
    },
    {
        name: 'expires cached ad segments even when no more ad playlists arrive',
        async run(source, path) {
            const { worker } = await playback(source, path);
            const segment = host + '/expired.ts';
            fixture(worker, segment, 'fresh segment bytes');
            worker.run(`AdSegmentCache.set(${json(segment)}, Date.now()); advance(120001);`);
            const response = await worker.run(`fetch(${json(segment)})`);
            assert.equal(await response.text(), 'fresh segment bytes', 'expired cache entries cannot blank later playback');
        },
    },
    {
        name: 'preserves the active version when an older script skips installation',
        async run(source, path) {
            const page = loadScript('', 'empty.js');
            page.run('window.twitchAdSolutionsVersion = 1000;');
            page.run(source, path);
            assert.equal(page.run('window.twitchAdSolutionsVersion'), 1000,
                'skipping an older script must not let another older blocker replace the active one');
        },
    },
    {
        name: 'returns or rejects every playlist fetch',
        legacy: true,
        async run(source, path) {
            const { worker } = await playback(source, path);
            fixture(worker, mediaUrl, '', { readError: 'fixture body read failed' });
            const failed = await outcome(worker.run(`fetch(${json(mediaUrl)})`));
            assert.equal(failed.state, 'rejected', 'a body read failure reaches the playback caller');
            assert.match(failed.message, /fixture body read failed/);

            fixture(worker, mediaUrl, plainMedia);
            const recovered = await outcome(worker.run(`fetch(${json(mediaUrl)})`));
            assert.equal(recovered.state, 'fulfilled');
            assert.equal(await recovered.value.text(), plainMedia);
            fixture(worker, `${masterUrl}&new=1`, '', { networkError: 'fixture network failure' });
            const missing = await outcome(worker.run(`fetch(${json(`${masterUrl}&new=1`)})`));
            assert.equal(missing.state, 'rejected', 'a master playlist request also settles after a network failure');
        },
    },
    {
        name: 'returns sanitized ad links in the playlist',
        legacy: true,
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`
                if (typeof BackupPlayerTypes !== 'undefined') BackupPlayerTypes = [];
                if (typeof OPT_BACKUP_PLAYER_TYPES !== 'undefined') OPT_BACKUP_PLAYER_TYPES = [];
            `);
            fixture(worker, mediaUrl, adMedia);
            const response = await outcome(worker.run(`fetch(${json(mediaUrl)})`));
            assert.equal(response.state, 'fulfilled');
            const body = await response.value.text();
            assert.doesNotMatch(body, /tracking\.invalid/);
            assert.match(body, /X-TV-TWITCH-AD-URL="https:\/\/twitch\.tv"/);
            assert.match(body, /X-TV-TWITCH-AD-CLICK-TRACKING-URL="https:\/\/twitch\.tv"/);
            assert.match(body, /live\.ts/);
        },
    },
    {
        name: 'preserves Fetch request forms and mixed GraphQL operations',
        async run(source, path) {
            const page = loadScript(source, path);
            const unrelated = 'https://other.invalid/log?q=gql';
            fixture(page, unrelated, 'untouched');
            const simple = await page.run(`fetch(${json(unrelated)})`);
            assert.equal(await simple.text(), 'untouched', 'unrelated requests bypass the GraphQL hook');
            fixture(page, gqlUrl, 'ok');
            const playback = {operationName: 'PlaybackAccessToken', variables: {playerType: 'frontpage'}};
            await page.run(`const observedWorker = new Worker('blob:https://www.twitch.tv/fixture');`);
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST',
                headers: {'X-Device-Id': 'fixture-device', 'Client-Integrity': 'fixture-integrity',
                    'Authorization': 'fixture-authorization', 'Client-Version': 'fixture-version',
                    'Client-Session-Id': 'fixture-session'},
                body: ${json(json(playback))}
            })`);
            const nativeCall = page.evaluate('requests.at(-1)');
            assert.equal(JSON.parse(nativeCall.body).variables.playerType, 'popout');
            assert.equal(nativeCall.headers.authorization, 'fixture-authorization');
            const events = new Map(page.evaluate('observedWorker.messages').map(({key, value}) => [key, value]));
            assert.equal(events.get(path.startsWith('vaft/') ? 'UpdateDeviceId' : 'UboUpdateDeviceId'), 'fixture-device');
            assert.equal(events.get('UpdateClientIntegrityHeader'), 'fixture-integrity');
            assert.equal(events.get('UpdateAuthorizationHeader'), 'fixture-authorization');
            if (path.startsWith('vaft/')) {
                assert.equal(events.get('UpdateClientVersion'), 'fixture-version');
                assert.equal(events.get('UpdateClientSession'), 'fixture-session');
            }
            const offOriginBody = json(playback);
            await page.run(`fetch(${json(unrelated)}, {method: 'POST', headers: {}, body: ${json(offOriginBody)}})`);
            assert.equal(page.evaluate('requests.at(-1).body'), offOriginBody);
            const miniPlayer = json({operationName: 'PlaybackAccessToken', variables: {playerType: 'picture-by-picture'}});
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: {}, body: ${json(miniPlayer)}})`);
            assert.equal(page.evaluate('requests.at(-1).body'), '');
            await page.run(`fetch(new Request(${json(gqlUrl)}, {method: 'POST', body: ${json(miniPlayer)}}))`);
            assert.equal(page.evaluate('requests.at(-1).body'), '');
            const original = [
                { operationName: 'UnrelatedOperation', variables: { playerType: 'keep' } },
                { operationName: 'PlaybackAccessToken', variables: { playerType: 'frontpage' } },
            ];
            await page.run(`fetch(new Request(${json(gqlUrl)}, {
                method: 'POST',
                headers: new Headers([['authorization', 'fixture-only']]),
                body: ${json(json(original))}
            }))`);
            const observed = page.evaluate('requests.at(-1)');
            const operations = JSON.parse(observed.body);
            assert.equal(operations[0].variables.playerType, 'keep', 'sibling GraphQL payload is unchanged');
            assert.equal(operations[1].variables.playerType, 'popout', 'playback operation still reaches the configured player type');
            assert.equal(page.run('AuthorizationHeader'), 'fixture-only');
        },
    },
    {
        // Twitch stitches ad breaks into a past broadcast for about half of all devices, picked by the device ID
        // sent with the request for its access token. A request without one gets the plain recording.
        name: 'asks for a past broadcast without the device ID that selects ads',
        async run(source, path) {
            const page = loadScript(source, path);
            fixture(page, gqlUrl, 'ok');
            const token = variables => ({ operationName: 'PlaybackAccessToken', variables: { playerType: 'popout', ...variables } });
            const pastBroadcast = token({ isLive: false, isVod: true, vodID: '123', login: '' });
            const headers = json({ 'X-Device-Id': 'fixture-device', 'Authorization': 'fixture-authorization', 'Client-Id': 'fixture-client' });
            const sent = () => page.evaluate('requests.at(-1)');

            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json(pastBroadcast))}})`);
            assert.equal(sent().headers['x-device-id'], undefined, 'the device ID is left out');
            assert.equal(sent().headers.authorization, 'fixture-authorization', 'the viewer stays signed in');
            assert.equal(sent().headers['client-id'], 'fixture-client');
            assert.deepEqual(JSON.parse(sent().body), pastBroadcast, 'the request itself is unchanged');

            await page.run(`fetch(new Request(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json([pastBroadcast]))}}))`);
            assert.equal(sent().headers['x-device-id'], undefined, 'a Request object is handled the same way');
            assert.equal(sent().headers.authorization, 'fixture-authorization');
            assert.deepEqual(JSON.parse(sent().body), [pastBroadcast]);

            // The player asks as the site player, which the script turns into the popout player as before.
            const player = token({ isLive: false, isVod: true, vodID: '123', login: '', playerType: 'site' });
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json(player))}})`);
            assert.equal(sent().headers['x-device-id'], undefined, 'the player\'s own request leaves the device ID out');
            assert.equal(sent().headers.authorization, 'fixture-authorization');
            assert.equal(JSON.parse(sent().body).variables.playerType, 'popout');

            // A video's own page asks first from a script in its HTML, under a second name and header spelling.
            const early = { ...pastBroadcast, operationName: 'PlaybackAccessToken_Template', query: 'query fixture' };
            const earlyHeaders = json({ 'Device-ID': 'fixture-device', 'Client-Id': 'fixture-client' });
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${earlyHeaders}, body: ${json(json(early))}})`);
            assert.equal(sent().headers['device-id'], undefined, "the page's early request leaves the device ID out too");
            assert.equal(sent().headers['client-id'], 'fixture-client');
            assert.deepEqual(JSON.parse(sent().body), early);

            const live = token({ isLive: true, isVod: false, vodID: '', login: 'fixture' });
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json(live))}})`);
            assert.equal(sent().headers['x-device-id'], 'fixture-device', 'a live stream keeps its device ID');
            const unrelated = { operationName: 'UnrelatedOperation', variables: { isVod: true } };
            await page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json(unrelated))}})`);
            assert.equal(sent().headers['x-device-id'], 'fixture-device', 'other operations keep their device ID');
        },
    },
    {
        // A token that still asks for stitched ad breaks (a viewer picked by their account) is exchanged for the
        // one Twitch gives a signed-out viewer, when that viewer may watch and gets the plain recording.
        name: 'takes the signed-out token when a past broadcast still comes with ads',
        async run(source, path) {
            const page = loadScript(source, path);
            const request = { operationName: 'PlaybackAccessToken', variables: { isLive: false, isVod: true, vodID: '123', login: '', playerType: 'popout' } };
            const answer = (token, signature) => ({ data: { videoPlaybackAccessToken: { value: json(token), signature, __typename: 'PlaybackAccessToken' } } });
            const ads = { vod_ssai_options: { enabled: true, ssai_options: { midrolls: true } } };
            const mine = answer({ vod_id: 123, user_id: 7, authorization: { forbidden: false }, ...ads }, 'mine');
            const plain = answer({ vod_id: 123, user_id: null, authorization: { forbidden: false } }, 'signed-out');
            const headers = json({ 'X-Device-Id': 'fixture-device', 'Authorization': 'fixture-authorization',
                'Client-Integrity': 'fixture-integrity', 'Client-Session-Id': 'fixture-session', 'Client-Id': 'fixture-client' });
            const ask = body => page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: ${headers}, body: ${json(json(body))}})`);
            const count = () => page.evaluate('requests.length');

            fixture(page, gqlUrl, [json(mine), json([plain])]);
            let before = count();
            assert.equal(await (await ask(request)).text(), json(plain), 'the player gets the token without ad breaks');
            assert.equal(count() - before, 2);
            const second = page.evaluate('requests.at(-1)');
            for (const name of ['authorization', 'client-integrity', 'client-session-id', 'x-device-id']) {
                assert.equal(second.headers[name], undefined, `the signed-out request has no ${name}`);
            }
            assert.equal(second.headers['client-id'], 'fixture-client');
            assert.deepEqual(JSON.parse(second.body), [request]);

            const sibling = { data: { user: { id: 'fixture-user' } } };
            fixture(page, gqlUrl, [json([sibling, mine]), json([plain])]);
            assert.equal(await (await ask([{ operationName: 'UnrelatedOperation', variables: {} }, request])).text(), json([sibling, plain]));
            assert.deepEqual(JSON.parse(page.evaluate('requests.at(-1).body')), [request], 'only the token is asked for again');

            const unusable = [
                ['a viewer who must be signed in keeps their own token', json([answer({ vod_id: 123, authorization: { forbidden: true } }, 'signed-out')])],
                ['a signed-out token with ad breaks changes nothing', json([answer({ vod_id: 123, authorization: { forbidden: false }, ...ads }, 'signed-out')])],
                ['a broadcast with qualities kept for subscribers keeps the viewer\'s own token',
                    json([answer({ vod_id: 123, authorization: { forbidden: false }, chansub: { restricted_bitrates: ['chunked'] } }, 'signed-out')])],
                ['an unreadable signed-out answer changes nothing', 'not json'],
                ['a signed-out request that fails changes nothing', { networkError: 'offline' }],
            ];
            for (const [message, signedOut] of unusable) {
                fixture(page, gqlUrl, [json(mine), signedOut]);
                assert.equal(await (await ask(request)).text(), json(mine), message);
            }

            fixture(page, gqlUrl, [json(plain), 'a second request was made']);
            before = count();
            assert.equal(await (await ask(request)).text(), json(plain));
            assert.equal(count() - before, 1, 'a token without ad breaks needs no second request');
        },
    },
    {
        // Past broadcasts get their ads from the page: the player asks Twitch whether it may show one, then
        // shows the break over the video. The answer the player reads must be that it may not.
        name: 'declines the ad breaks the page asks Twitch for',
        async run(source, path) {
            const page = loadScript(source, path);
            const permission = { operationName: 'VideoAdRequestDecline', variables: { context: { rollType: 'PREROLL' } } };
            const allowed = () => ({ data: { adContext: { id: 'fixture', radToken: 'fixture-token',
                declineState: { reason: null, shouldDecline: false, __typename: 'AdContextDeclineState' }, __typename: 'AdContext' } } });
            const ask = body => page.run(`fetch(${json(gqlUrl)}, {method: 'POST', headers: {}, body: ${json(json(body))}})`);

            fixture(page, gqlUrl, json(allowed()), { status: 200, headers: { 'content-type': 'application/json' } });
            const single = await ask(permission);
            assert.equal(single.status, 200);
            assert.equal(single.headers.get('content-type'), 'application/json');
            const answer = await single.json();
            assert.equal(answer.data.adContext.declineState.shouldDecline, true, 'the player is told not to show the break');
            assert.ok(answer.data.adContext.declineState.reason, 'the player only declines when it is given a reason');
            assert.equal(answer.data.adContext.radToken, 'fixture-token', 'the rest of the answer is unchanged');
            assert.deepEqual(JSON.parse(page.evaluate('requests.at(-1).body')), permission, 'the request reaches Twitch unchanged');

            const sibling = { data: { user: { id: 'fixture-user' } } };
            fixture(page, gqlUrl, json([sibling, allowed()]));
            const batch = await (await ask([{ operationName: 'UnrelatedOperation', variables: {} }, permission])).json();
            assert.equal(json(batch[0]), json(sibling), 'a sibling answer in the same batch is unchanged');
            assert.equal(batch[1].data.adContext.declineState.shouldDecline, true);
            assert.ok(batch[1].data.adContext.declineState.reason);

            const refused = allowed();
            refused.data.adContext.declineState = { reason: 'reason_fixture', shouldDecline: true, __typename: 'AdContextDeclineState' };
            fixture(page, gqlUrl, json(refused));
            assert.equal(await (await ask(permission)).text(), json(refused), "Twitch's own refusal keeps its reason");

            for (const unusable of ['not json', json({ errors: [{ message: 'service error' }], data: { adContext: null } })]) {
                fixture(page, gqlUrl, unusable, { status: 200 });
                assert.equal(await (await ask(permission)).text(), unusable, 'an answer with nothing to decline passes through');
            }
            fixture(page, gqlUrl, json(allowed()));
            assert.equal(await (await ask({ operationName: 'UnrelatedOperation', variables: {} })).text(), json(allowed()),
                'other operations keep their answers');
            fixture(page, gqlUrl, '', { networkError: 'offline' });
            assert.deepEqual(await outcome(ask(permission)), { state: 'rejected', message: 'offline' });
        },
    },
    {
        name: 'handles relative playlist variants and preserves an unchanged response',
        async run(source, path) {
            const page = loadScript(source, path);
            const worker = loadWorker(page);
            const relative = './fixture/quality.m3u8?sig=dummy';
            const resolved = 'https://usher.ttvnw.net/api/channel/hls/fixture/quality.m3u8?sig=dummy';
            const body = masterPlaylist(relative, { codecs: false });
            fixture(worker, masterUrl, body, {headers: {'x-fixture': 'kept'}});
            fixture(worker, resolved, plainMedia);

            const initial = await outcome(worker.run(`fetch(${json(masterUrl)})`));
            assert.equal(initial.state, 'fulfilled', 'optional playlist metadata does not block playback');
            assert.equal(initial.value.url, masterUrl, 'unchanged playlist keeps its resolution base URL');
            assert.equal(initial.value.headers.get('x-fixture'), 'kept');
            assert.equal(await initial.value.text(), body);
            const refreshed = await outcome(worker.run(`fetch(${json(masterUrl)})`));
            assert.equal(refreshed.state, 'fulfilled', 'relative query-bearing variants are valid during cache health checks');
            assert.ok(worker.evaluate('requests').some(record => record.url === resolved));
            worker.run(`processM3U8 = async () => { throw new Error('fixture media transform failed'); };`);
            const restoredMedia = await outcome(worker.run(`fetch(${json(resolved)})`));
            assert.equal(restoredMedia.state, 'fulfilled', 'optional media rewriting falls back to the downloaded bytes');
            assert.equal(restoredMedia.value.url, resolved);
            assert.equal(await restoredMedia.value.text(), plainMedia);

            const secondChannel = masterUrl.replace('/test.m3u8', '/second.m3u8');
            fixture(worker, secondChannel, body, { headers: { 'x-fixture': 'fallback' } });
            worker.run(`parseAttributes = () => { throw new Error('fixture master transform failed'); };`);
            const restoredMaster = await outcome(worker.run(`fetch(${json(secondChannel)})`));
            assert.equal(restoredMaster.state, 'fulfilled', 'optional master rewriting falls back to the downloaded bytes');
            assert.equal(restoredMaster.value.url, secondChannel);
            assert.equal(restoredMaster.value.headers.get('x-fixture'), 'fallback');
            assert.equal(await restoredMaster.value.text(), body);

            const reload = (await playback(source, path)).worker;
            const refreshedMaster = masterUrl + '&p=2&sig=second&token=dummy';
            const modified = masterPlaylist(mediaUrl) + '# cached playback choice\n';
            fixture(reload, refreshedMaster, masterPlaylist(mediaUrl));
            reload.run(`
                const originalStream = StreamInfos.test;
                if (typeof AdSignifier !== 'undefined') {
                    originalStream.ModifiedM3U8 = ${json(modified)};
                    originalStream.IsUsingModifiedM3U8 = true;
                } else {
                    originalStream.BackupEncodings = ${json(modified)};
                }
            `);
            const reloaded = await outcome(reload.run(`fetch(${json(refreshedMaster)})`));
            assert.equal(reloaded.state, 'fulfilled');
            assert.equal(reload.run('StreamInfos.test === originalStream'), true, 'rotating master query parameters retain channel state');
            assert.equal(await reloaded.value.text(), modified, 'player reload receives the prepared playlist');

            const backup = (await playback(source, path)).worker;
            backup.run(`
                graphQLResponse = {status: 200, body: JSON.stringify({
                    data: {streamPlaybackAccessToken: {signature: 'dummy-sig', value: 'dummy-token'}}
                })};
            `);
            const backupMaster = `${masterUrl}&sig=dummy-sig&token=dummy-token`;
            const backupRelative = './fixture/backup-quality.m3u8?sig=dummy';
            const backupUrl = 'https://usher.ttvnw.net/api/channel/hls/fixture/backup-quality.m3u8?sig=dummy';
            fixture(backup, backupMaster, masterPlaylist(backupRelative));
            fixture(backup, backupUrl, timedMedia([[0, 'live', './segment.ts']]));
            fixture(backup, mediaUrl, timedMedia([[0, 'Amazon', host + '/main-ad.ts']]));
            const switched = await outcome(backup.run(`fetch(${json(mediaUrl)})`));
            assert.equal(switched.state, 'fulfilled', 'backup stream still serves media');
            assert.equal(switched.value.url, mediaUrl);
            assert.match(await switched.value.text(), /https:\/\/usher\.ttvnw\.net\/api\/channel\/hls\/fixture\/segment\.ts/);
        },
    },
    {
        name: 'retries backup playback on a later ad break after temporary failure',
        only: 'video-swap-new',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(`
                OPT_BACKUP_PLAYER_TYPES = ['fixture'];
                graphQLResponse = { status: 503, body: '{}' };
            `);
            fixture(worker, mediaUrl, adMedia);
            const first = await outcome(worker.run(`fetch(${json(mediaUrl)})`));
            assert.equal(first.state, 'fulfilled');
            assert.equal(worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest').length"), 1);
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            fixture(worker, mediaUrl, adMedia);
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(worker.evaluate("workerMessages.filter(m => m.key === 'FetchRequest').length"), 2);
        },
    },
    {
        name: 'keeps newer preferences and restores absent slots',
        legacy: true,
        async run(source, path) {
            const page = loadScript(source, path);
            const result = page.evaluate(`(() => {
                const activity = installPlayer();
                localStorage.setItem('volume', '0.1');
                dispatch('DOMContentLoaded');
                reloadTwitchPlayer(false);
                localStorage.setItem('volume', '0.9');
                advance(3000);
                return { activity, volume: localStorage.getItem('volume'),
                    quality: localStorage.getItem('video-quality'), muted: localStorage.getItem('video-muted') };
            })()`);
            assert.ok(result.activity.includes('reload'), 'failure-path fixture actually reloads the player');
            assert.equal(result.volume, '0.9', 'fresh volume choice survives delayed restore');
            assert.equal(result.quality, null, 'previously absent quality remains absent');
            assert.equal(result.muted, null, 'previously absent mute remains absent');

            const overlap = loadScript(source, path).evaluate(`(() => {
                installPlayer();
                if (typeof ReloadPlayerDelay !== 'undefined') ReloadPlayerDelay = 0;
                localStorage.setItem('volume', '0.1');
                dispatch('DOMContentLoaded');
                reloadTwitchPlayer(false);
                advance(1000);
                localStorage.setItem('volume', '0.9');
                reloadTwitchPlayer(false);
                advance(2000);
                const during = localStorage.getItem('volume');
                advance(1000);
                return { during, after: localStorage.getItem('volume') };
            })()`);
            assert.deepEqual(overlap, { during: '0.4', after: '0.9' }, 'the newer reload owns its own restore');
        },
    },
    {
        name: 'releases retired workers and generated Blob URLs',
        legacy: true,
        async run(source, path) {
            if (path.startsWith('strip/')) {
                const { page, worker } = await playback(source, path);
                assert.equal(page.run('objectUrls.size'), 1);
                page.run("capturedWorkers[0].emit('message', {key: 'fixture-ready'})");
                assert.equal(page.run('objectUrls.size'), 0);
                worker.run(`AdSegmentCache.set('https://cdn.invalid/expired.ts', Date.now() - 120001);`);
                const media = await outcome(worker.run(`fetch(${json(mediaUrl)})`));
                assert.equal(media.state, 'fulfilled');
                assert.equal(worker.run('AdSegmentCache.size'), 0);
                return;
            }
            const page = loadScript(source, path);
            const result = page.evaluate(`(() => {
                const older = new Worker('blob:https://www.twitch.tv/old');
                const active = new Worker('blob:https://www.twitch.tv/current');
                older.terminate();
                simulateAds(1);
                const waiting = objectUrls.size;
                active.emit('message', {key: 'fixture-ready'});
                return { stale: older.messages.length, active: active.messages.length,
                    waiting, retained: objectUrls.size, retired: older.terminated, revoked: revoked.length };
            })()`);
            assert.deepEqual(result, { stale: 0, active: 1, waiting: 1, retained: 0, retired: true, revoked: 2 });

            const worker = (await playback(source, path)).worker;
            for (let i = 0; i < 18; i++) {
                const nextMaster = masterUrl.replace('/test.m3u8', `/channel${i}.m3u8`);
                const nextMedia = `${host}/channel${i}.m3u8`;
                fixture(worker, nextMaster, masterPlaylist(nextMedia));
                fixture(worker, nextMedia, plainMedia);
                const result = await outcome(worker.run(`fetch(${json(nextMaster)})`));
                assert.equal(result.state, 'fulfilled');
            }
            assert.equal(worker.run('Object.keys(StreamInfos).length'), 16);
            assert.equal(worker.run(`StreamInfosByUrl[${json(mediaUrl)}]`), undefined);
            assert.equal(worker.run(`StreamInfosByUrl[${json(`${host}/channel17.m3u8`)}].ChannelName`), 'channel17');

            const lastMaster = masterUrl.replace('/test.m3u8', '/channel17.m3u8');
            const retiredMedia = `${host}/channel17.m3u8`;
            const newMedia = `${host}/channel17-restarted.m3u8`;
            fixture(worker, retiredMedia, '', {status: 404});
            fixture(worker, newMedia, plainMedia);
            fixture(worker, lastMaster, masterPlaylist(newMedia));
            const restarted = await outcome(worker.run(`fetch(${json(lastMaster)})`));
            assert.equal(restarted.state, 'fulfilled');
            assert.equal(worker.run(`StreamInfosByUrl[${json(retiredMedia)}]`), undefined);
            assert.equal(worker.run(`StreamInfosByUrl[${json(newMedia)}].ChannelName`), 'channel17');

            const stalled = (await playback(source, path)).worker;
            fixture(stalled, mediaUrl, adMedia);
            stalled.run(`
                if (typeof BackupPlayerTypes !== 'undefined') {
                    BackupPlayerTypes = ['fixture'];
                } else OPT_BACKUP_PLAYER_TYPES = ['fixture'];
            `);
            const request = stalled.run(`fetch(${json(mediaUrl)})`);
            assert.equal((await outcome(request)).state, 'pending', 'fixture is waiting for the worker relay');
            stalled.run('advance(10000)');
            assert.equal((await outcome(request)).state, 'fulfilled', 'timed-out relay leaves playback with a playlist');
            assert.equal(stalled.run('pendingFetchRequests.size'), 0);

        },
    },
    {
        name: 'plays live video from a standby viewer while every new viewer has an ad',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run(tokenResponse('fresh'));
            setBackupTypes(worker, ['site']);
            fixture(worker, `${masterUrl}&sig=fresh&token=fresh`, masterPlaylist(host + '/fresh.m3u8'));
            fixture(worker, host + '/fresh.m3u8', timedMedia([[0, 'Amazon|2', host + '/fresh-ad-0.ts'], [2, 'Amazon|2', host + '/fresh-ad-2.ts']]));
            fixture(worker, host + '/standby.m3u8', timedMedia([[0, 'live', host + '/standby-0.ts'], [2, 'live', host + '/standby-2.ts']]));
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon|1', host + '/main-ad-0.ts'], [2, 'Amazon|1', host + '/main-ad-2.ts']]));
            for (const segment of ['fresh-ad-0.ts', 'fresh-ad-2.ts', 'main-ad-0.ts', 'main-ad-2.ts']) fixture(worker, host + '/' + segment, 'advert');
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);
            const text = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            assert.match(text, /standby-0\.ts[^]*standby-2\.ts/, 'the standby viewer supplies the live video from the first playlist');
            assert.doesNotMatch(text, /main-ad|fresh-ad/);
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), false, 'nothing is left to wait for');
        },
    },
    {
        name: 'holds back ad segments that run ahead of the live video of another viewer',
        only: 'vaft',
        async run(source, path) {
            // A preroll opens with several ad segments at once, so its newest ones are ahead of the live stream.
            const { worker } = await playback(source, path);
            setBackupTypes(worker, []);
            const ads = seconds => seconds.map(second => [second, 'Amazon|1', host + '/main-ad-' + second + '.ts']);
            const live = seconds => seconds.map(second => [second, 'live', host + '/standby-' + second + '.ts']);
            const read = async () => (await (await worker.run(`fetch(${json(mediaUrl)})`)).text()).split('\n').filter(line => line.endsWith('.ts')).map(line => line.slice(host.length + 1));
            for (const second of [10, 12, 14, 16, 18]) fixture(worker, host + '/main-ad-' + second + '.ts', 'advert');
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);

            fixture(worker, host + '/standby.m3u8', timedMedia(live([6, 8, 10])));
            fixture(worker, mediaUrl, timedMedia(ads([10, 12, 14, 16])));
            assert.deepEqual(await read(), ['standby-10.ts'], 'the player gets the segment that has live video and not yet the ones ahead of it');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), false, 'nothing is blocked, so no waiting state');

            fixture(worker, host + '/standby.m3u8', timedMedia(live([8, 10, 12])));
            fixture(worker, mediaUrl, timedMedia(ads([10, 12, 14, 16, 18])));
            assert.deepEqual(await read(), ['standby-10.ts', 'standby-12.ts'], 'each held segment arrives with its live video');

            fixture(worker, host + '/standby.m3u8', timedMedia(live([14, 16, 18, 20])));
            fixture(worker, mediaUrl, timedMedia([...ads([10, 12, 14, 16, 18]), [20, 'live', host + '/main-20.ts']], { marker: false }));
            assert.deepEqual(await read(), ['main-ad-10.ts', 'main-ad-12.ts', 'main-ad-14.ts', 'main-ad-16.ts', 'main-ad-18.ts', 'main-20.ts'], 'after the break the player has its own playlist again');
        },
    },
    {
        name: 'keeps one blocked segment in the playlist when every ad segment is ahead of the live video',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            setBackupTypes(worker, []);
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);
            fixture(worker, host + '/main-ad-10.ts', 'advert');
            fixture(worker, host + '/standby.m3u8', timedMedia([[4, 'live', host + '/standby-4.ts'], [6, 'live', host + '/standby-6.ts']]));
            fixture(worker, mediaUrl, timedMedia([10, 12, 14].map(second => [second, 'Amazon|1', host + '/main-ad-' + second + '.ts'])));
            const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            assert.deepEqual(playlist.split('\n').filter(line => line.endsWith('.ts')), [host + '/main-ad-10.ts'], 'a playlist without segments would stop the player');
            assert.notEqual(await (await worker.run(`fetch(${json(host + '/main-ad-10.ts')})`)).text(), 'advert');
        },
    },
    {
        name: 'holds back only the ad segments after the last live segment of the player',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            setBackupTypes(worker, []);
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);
            fixture(worker, host + '/standby.m3u8', timedMedia([[6, 'live', host + '/standby-6.ts'], [8, 'live', host + '/standby-8.ts']]));
            fixture(worker, mediaUrl, timedMedia([[10, 'Amazon|1', host + '/main-ad-10.ts'], [12, 'live', host + '/main-12.ts'], [14, 'Amazon|1', host + '/main-ad-14.ts']]));
            const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            assert.deepEqual(playlist.split('\n').filter(line => line.endsWith('.ts')), [host + '/main-ad-10.ts', host + '/main-12.ts']);
        },
    },
    {
        name: 'blocks ad segments when the live video of another viewer is not following',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            setBackupTypes(worker, []);
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);
            const ads = [10, 12, 14, 16, 18, 20, 22, 24].map(second => [second, 'Amazon|1', host + '/main-ad-' + second + '.ts']);
            fixture(worker, host + '/main-ad-24.ts', 'advert');
            fixture(worker, host + '/standby.m3u8', timedMedia([[8, 'live', host + '/standby-8.ts'], [10, 'live', host + '/standby-10.ts']]));
            fixture(worker, mediaUrl, timedMedia(ads));
            const playlist = await (await worker.run(`fetch(${json(mediaUrl)})`)).text();
            assert.ok(playlist.includes('main-ad-24.ts'), 'a playlist this far ahead of the other viewer is not held back');
            assert.notEqual(await (await worker.run(`fetch(${json(host + '/main-ad-24.ts')})`)).text(), 'advert');
            assert.equal(worker.run('StreamInfos.test.IsStrippingAdSegments'), true, 'the player is waiting');
        },
    },
    {
        name: 'stops asking a standby viewer whose playlist is gone',
        only: 'vaft',
        async run(source, path) {
            const { worker } = await playback(source, path);
            worker.run("graphQLResponse = {status: 503, body: '{}'};");
            setBackupTypes(worker, ['site']);
            fixture(worker, host + '/standby.m3u8', '', { status: 404 });
            fixture(worker, mediaUrl, timedMedia([[0, 'Amazon|1', host + '/main-ad-0.ts']]));
            fixture(worker, host + '/main-ad-0.ts', 'advert');
            worker.run(`dispatch('message', {key: 'StandbyViewers', value: {test: [{Opened: Date.now() - 120000, EncodingsM3U8: ${json(masterPlaylist(host + '/standby.m3u8'))}}]}})`);
            await worker.run(`fetch(${json(mediaUrl)})`);
            await worker.run(`fetch(${json(mediaUrl)})`);
            assert.equal(worker.evaluate("requests.filter(request => request.url.endsWith('/standby.m3u8')).length"), 1);
            assert.notEqual(await (await worker.run(`fetch(${json(host + '/main-ad-0.ts')})`)).text(), 'advert', 'the ad stays blocked');
        },
    },
    {
        name: 'tells the page which stream the player opened without the token of the player',
        only: 'vaft',
        async run(source, path) {
            const page = loadScript(source, path);
            const worker = loadWorker(page);
            const url = 'https://usher.ttvnw.net/api/channel/hls/test.m3u8?allow_source=true&sig=player-sig&token=player-token&play_session_id=player-session&p=123&acmb=player-context';
            fixture(worker, url, masterPlaylist(mediaUrl));
            fixture(worker, mediaUrl, plainMedia);
            await worker.run(`fetch(${json(url)})`);
            assert.deepEqual(worker.evaluate("workerMessages.find(message => message.key === 'PlayerStream')"),
                { key: 'PlayerStream', value: { channel: 'test', usherParams: '?allow_source=true', v2: false } });
        },
    },
    {
        name: 'opens signed-out standby viewers for the watched channel and the channels in view',
        only: 'vaft',
        async run(source, path) {
            const page = standbyPage(source, path, [['/watched', 0], ['/sidebar', 100], ['/videos/123', 150], ['/card', 300], ['/below', 2000]]);
            playerOpens(page, 'watched');
            await settle();
            page.run('advance(StandbyCheckDelay)');
            await settle();
            const tokens = page.evaluate(`requests.filter(request => request.url === ${json(gqlUrl)})`);
            assert.deepEqual(tokens.map(request => JSON.parse(request.body).variables.login).sort(), ['card', 'sidebar', 'watched']);
            for (const request of tokens) {
                assert.ok(!('authorization' in request.headers), 'a standby viewer is not tied to the login');
                assert.ok(request.headers['x-device-id'], 'each standby viewer has a device ID of its own');
            }
            assert.equal(new Set(tokens.map(request => request.headers['x-device-id'])).size, 3);
            for (const channel of ['watched', 'sidebar', 'card']) {
                assert.equal(page.evaluate(`requests.filter(request => request.url === ${json(host + '/' + channel + '.m3u8')}).length`), 1,
                    'the first playlist read starts the preroll of the viewer, so it is over when the player needs the viewer');
            }
            const stored = JSON.parse(page.run(`localStorage.getItem(${json(standbyKey)})`));
            assert.deepEqual(Object.keys(stored.Viewers).sort(), ['card', 'sidebar', 'watched']);
            assert.match(stored.Viewers.card[0].EncodingsM3U8, /card\.m3u8/);
            assert.doesNotMatch(JSON.stringify(stored), /fixture-login/);
            const sent = page.evaluate("Object.assign({}, ...capturedWorkers[0].messages.filter(message => message.key === 'StandbyViewers').map(message => message.value))");
            assert.deepEqual(sent, stored.Viewers, 'the player worker has every standby viewer');
        },
    },
    {
        name: 'opens no standby viewer before a player has loaded',
        only: 'vaft',
        async run(source, path) {
            const page = standbyPage(source, path, [['/sidebar', 100]]);
            page.run('advance(StandbyCheckDelay * 3)');
            await settle();
            assert.equal(page.evaluate('requests.length'), 0);
        },
    },
    {
        name: 'opens the next standby viewer of a channel when it is due and forgets the old ones',
        only: 'vaft',
        async run(source, path) {
            const page = standbyPage(source, path, [['/sidebar', 100]]);
            playerOpens(page, 'sidebar');
            await settle();
            const viewers = () => loadWorker(page).evaluate('StandbyViewers.sidebar');
            const first = viewers()[0].Opened;
            page.run('advance(StandbyRenewDelay - StandbyCheckDelay)');
            await settle();
            assert.equal(viewers().length, 1, 'one viewer is enough until the next is due');
            page.run('advance(StandbyCheckDelay * 2)');
            await settle();
            assert.equal(viewers().length, 2, 'the earlier viewer stays while the new one has its preroll');
            page.run('advance(StandbyMaxAge - StandbyRenewDelay)');
            assert.deepEqual(viewers().map(viewer => viewer.Opened > first), [true], 'a viewer past its useful age is forgotten');
        },
    },
    {
        name: 'waits before opening a standby viewer again for a channel that did not open',
        only: 'vaft',
        async run(source, path) {
            const page = standbyPage(source, path, [['/offline', 100]]);
            fixture(page, 'https://usher.ttvnw.net/api/channel/hls/offline.m3u8?allow_source=true&sig=standby&token=standby', '', { status: 404 });
            playerOpens(page, 'offline');
            await settle();
            page.run('advance(StandbyCheckDelay * 3)');
            await settle();
            assert.equal(page.evaluate(`requests.filter(request => request.url === ${json(gqlUrl)}).length`), 1);
            page.run('advance(StandbyRenewDelay)');
            await settle();
            page.run('advance(StandbyCheckDelay)');
            await settle();
            assert.equal(page.evaluate(`requests.filter(request => request.url === ${json(gqlUrl)}).length`), 2);
        },
    },
    {
        name: 'does not keep a standby viewer whose first playlist could not be read',
        only: 'vaft',
        async run(source, path) {
            const page = standbyPage(source, path, [['/unread', 100]]);
            fixture(page, host + '/unread.m3u8', '', { status: 404 });
            playerOpens(page, 'unread');
            await settle();
            assert.deepEqual(loadWorker(page).evaluate('StandbyViewers'), {});
        },
    },
    {
        name: 'hands stored standby viewers to a new player worker',
        only: 'vaft',
        async run(source, path) {
            const page = loadScript(source, path);
            page.run(`localStorage.setItem(${json(standbyKey)}, JSON.stringify({UsherParams: '?allow_source=true', V2API: false, Viewers: {
                recent: [{Opened: Date.now() - 60000, EncodingsM3U8: 'recent-master'}],
                old: [{Opened: Date.now() - StandbyMaxAge - 1000, EncodingsM3U8: 'old-master'}]
            }}))`);
            assert.deepEqual(loadWorker(page).evaluate('StandbyViewers'), { recent: [{ Opened: page.run('Date.now()') - 60000, EncodingsM3U8: 'recent-master' }] });
            page.run(`localStorage.setItem(${json(standbyKey)}, '{"Viewers": {"damaged": [null, 3], "broken": 5}, "UsherParams": 7}')`);
            assert.deepEqual(loadWorker(page).evaluate('StandbyViewers'), {}, 'a damaged store starts empty');
        },
    },
    {
        name: 'takes over from an upstream copy that loaded first',
        async run(source, path) {
            // Upstream pixeltris builds use version 24 at most and leave a Worker class naming twitch.
            const page = loadScript('', 'empty.js');
            page.run(`
                window.twitchAdSolutionsVersion = 24;
                window.Worker = class extends Worker { upstream() { return 'twitch upstream hook'; } };
            `);
            page.run(source, path);
            const worker = page.run(`new Worker('blob:https://www.twitch.tv/player-fixture')`);
            assert.ok(worker.source, 'this script wraps the player worker');
            assert.equal(typeof worker.upstream, 'undefined', 'the upstream Worker class is removed');

            const newer = loadScript('', 'empty.js');
            newer.run('window.twitchAdSolutionsVersion = 1000;');
            newer.run(source, path);
            assert.equal(newer.run(`new Worker('blob:https://www.twitch.tv/player-fixture').source`), undefined,
                'a newer copy that loaded first keeps control');
        },
    },
];

module.exports = { cases };
