# Troubleshooting

Fixes for common problems with VAFT and video-swap-new. Start by updating the script and reloading Twitch: many
problems are already fixed in the newest version.

## The script doesn't seem to run

- **Chrome, Edge or Brave with Tampermonkey or Violentmonkey:** the browser has to allow user scripts. Go to
  `chrome://extensions`, click **Details** on the userscript manager, and turn on **Allow user scripts**.
- **uBlock Origin:** check the filter and the `userResourcesLocation` URL from the
  [README](README.md#using-ublock-origin-instead), then restart the browser.
- **Check it's running:** open the browser's developer console (F12), reload a stream and search the console for
  `hookWorkerFetch (vaft)` or `hookWorkerFetch (video-swap-new)`. If it isn't there, the script isn't loading.
- **Another ad blocker for Twitch** can stop it working. Turn the others off and keep one.

## The player shows a loading wheel or black screen during an ad

The **Ads blocked - waiting for ad-free video** banner means there was no ad-free video for that moment, so the
script is holding back the ad. The video can stay black or keep loading until the break ends; it comes back by
itself. Older versions called this `Blocking ads (stripping)`.

With VAFT there are two times you'll see it:

- **A channel's ad break for all its viewers,** usually up to three minutes. Twitch sends that ad to every viewer,
  so no ad-free video of those minutes exists and the script waits for the break to end.
- **The first channel you open** after arriving at Twitch, for up to about a minute. Channels you open after that
  from the sidebar or the page start straight away.

If it's still stuck after the break, reload Twitch.

Some systems also show a black screen for a while when the player reloads at the start or end of a break. There's no
fix for this yet; try the other script.

## The stream looks offline during ads

This is a known problem without a fix yet. See
[the original project's report](https://github.com/pixeltris/TwitchAdSolutions/issues/477).

## Freezing, buffering or out-of-sync audio (VAFT)

The player can stall when it switches streams during an ad. VAFT watches for this and pauses and resumes the player
for you. If it still happens, you can change these settings near the top of the script, in `declareOptions`:

- `PlayerBufferingDoPlayerReload = true`: reload the player instead of pausing and resuming. This fixes more stalls
  but takes a little longer.
- `PlayerBufferingDelay` and `PlayerBufferingSameStateCount`: raise these if it kicks in while the stream is
  genuinely buffering.
- `PlayerBufferingMinRepeatDelay`: raise it if it kicks in too often, lower it if it waits too long to try again.
- `AlwaysReloadPlayerOnAd = true`: reload the player at the start of every ad, which can stop freezes there.
- `PlayerBufferingFix = false`: turn this off completely.

An automatic update replaces the script, so it undoes these changes. To keep them, turn off updates for the script
in your userscript manager and check back here for new versions yourself.

## Freezing or buffering during ads (video-swap-new)

There's no fix for this in video-swap-new. Try VAFT instead.

## Twitch on a phone

The scripts work only on Twitch in a desktop browser. See the [full list](full-list.md) for options on phones.

## Something else

[Report it here](https://github.com/ahizechi/TwitchAdSolutions/issues) with your browser, your userscript manager
or uBlock Origin, and the script's version.
