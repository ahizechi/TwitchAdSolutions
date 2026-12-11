# TwitchAdSolutions

**Watch Twitch streams without sitting through ad breaks.**

A free script for Twitch in your desktop browser. When an ad break starts, it switches your player to an ad-free
copy of the same stream, then switches back when the break ends. If Twitch has no ad-free copy to give, it cuts the
ad out instead. Everything runs in your browser: no account, no proxy, nothing to sign up for.

## Install

You need Twitch in a desktop browser such as Chrome, Edge, Brave or Firefox.

1. Install a userscript manager: [Violentmonkey](https://violentmonkey.github.io/) or
   [Tampermonkey](https://www.tampermonkey.net/). Greasemonkey doesn't work.
2. Open **[Install VAFT](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft.user.js)**
   and click **Install**.
3. Turn off any other Twitch ad blocker, including an older copy of this script. Two blockers fighting over the
   same player cause freezes and black screens.
4. Reload Twitch. That's it.

Already using the original [TwitchAdSolutions by pixeltris](https://github.com/pixeltris/TwitchAdSolutions)? It
stopped being updated in March 2026. Open the install link above and your userscript manager offers to replace it.

### Using uBlock Origin instead

1. Open the uBlock Origin dashboard. In **My filters**, add `twitch.tv##+js(twitch-videoad)` and click **Apply
   changes**.
2. In **Settings**, tick **I am an advanced user**, then click the gear next to it. Add the
   [VAFT resource URL](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft-ublock-origin.js)
   to `userResourcesLocation`, with a space between it and any URL already there.
3. Restart the browser and reload Twitch.

## How to use it

There's nothing to set up. Watch Twitch as usual.

- **When an ad break starts,** the stream keeps playing from an ad-free copy at full quality. Now and then the only
  clean copy is 360p, and you'll watch at that until the break ends.
- **If there's no clean copy,** the ad stays blocked and the player shows **Ads blocked - waiting for ad-free
  video**. The stream comes back by itself, at the latest when the break ends.
- **When the break ends,** the player reloads for a moment and goes back to your quality and volume.
- **If the stream freezes** while it still has video to play, the script pauses and resumes it for you.

Good to know:

- Use one Twitch ad blocker at a time.
- The Twitch mobile site and apps aren't supported.
- If VAFT doesn't work well for you, try video-swap-new instead (install one, not both):

| Script | When to use it | Install |
| --- | --- | --- |
| **VAFT** | Recommended for everyone. | [Userscript](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft.user.js) · [uBlock Origin](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft-ublock-origin.js) |
| video-swap-new | If VAFT doesn't work well for you. | [Userscript](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/video-swap-new/video-swap-new.user.js) · [uBlock Origin](https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/video-swap-new/video-swap-new-ublock-origin.js) |

## Updates

Violentmonkey keeps the script up to date by itself, and uBlock Origin updates it along with its filter lists.
Reload Twitch after an update to use it.

### Automatic updates in Tampermonkey

Tampermonkey only installs updates by itself if you turn that on:

1. Open **Tampermonkey → Dashboard → Settings**. Under **Userscript Update**, set **Check Interval** to **Every
   Day** and turn on **Automatic installation**.
2. Go back to **Installed Userscripts** and click the pencil next to **TwitchAdSolutions (vaft)**. On that script's
   **Settings** tab, under **Updates**, turn on **Check for updates** and check that **Update URL** is:

   ```text
   https://raw.githubusercontent.com/ahizechi/TwitchAdSolutions/master/vaft/vaft.user.js
   ```

3. Click **Save** if you changed anything. To update right away, click **Check for userscript updates** on the same
   panel.

If **Update URL** shows a pixeltris address, install from the link above once to switch to this copy. Tampermonkey
may warn that the update URL changed; that's expected.

## Privacy

The script runs only on twitch.tv and only talks to Twitch. To find an ad-free copy, it asks Twitch for the stream
the way a signed-out viewer would, so those requests aren't tied to your account. It doesn't collect or send
anything about you.

## Uninstall

- **Userscript manager:** open its dashboard and delete **TwitchAdSolutions (vaft)**.
- **uBlock Origin:** delete the `twitch.tv##+js(twitch-videoad)` filter and the URL you added to
  `userResourcesLocation`. Leave any other URLs there, or write `unset` if none are left.

## Questions and problems

Black screen, buffering during ads, or the script not loading? See the [troubleshooting guide](issues.md).
Still not working? [Report it here](https://github.com/ahizechi/TwitchAdSolutions/issues) with your browser, your
userscript manager or uBlock Origin, and the script's version.

## Other options

These are separate projects by other people.

- [TTV LOL PRO](https://github.com/younesaassila/ttv-lol-pro): [Chrome](https://chromewebstore.google.com/detail/ttv-lol-pro/bpaoeijjlplfjbagceilcgbkcdjbomjd), [Firefox](https://addons.mozilla.org/addon/ttv-lol-pro/). Routes video through proxies, which can buffer or go down.
- [Purple AdBlock](https://github.com/arthurbolsoni/Purple-adblock/): [Chrome](https://chromewebstore.google.com/detail/purple-ads-blocker/lkgcfobnmghhbhgekffaadadhmeoindg), [Firefox](https://addons.mozilla.org/en-US/firefox/addon/purpleadblock/), [userscript](https://raw.githubusercontent.com/arthurbolsoni/Purple-adblock/refs/heads/main/platform/tampermonkey/dist/purpleadblocker.user.js).
- [AdGuard Extra](https://github.com/AdguardTeam/AdGuardExtra/): [Chrome](https://chromewebstore.google.com/detail/adguard-extra-beta/mglpocjcjbekdckiahfhagndealpkpbj), [Firefox](https://github.com/AdguardTeam/AdGuardExtra/#firefox), [userscript](https://userscripts.adtidy.org/release/adguard-extra/1.0/adguard-extra.user.js).
- Alternate Player for Twitch.tv: [Firefox](https://addons.mozilla.org/en-US/firefox/addon/twitch_5/).
- [TTV Ad Mute](https://github.com/drj101687/ttv-ad-mute): [Firefox](https://addons.mozilla.org/en-US/firefox/addon/twitch-tv-ad-mute/). Mutes ads instead of removing them.
- [Twitch Turbo](https://www.twitch.tv/turbo): Twitch's own paid, ad-free subscription.

More in the [full list](full-list.md).

## Credits and licence

Built on the work of [pixeltris and the TwitchAdSolutions contributors](https://github.com/pixeltris/TwitchAdSolutions),
[VideoAdBlockForTwitch](https://github.com/muleyo/VideoAdBlockForTwitch#credits) and saucettv. Backup stream
choices follow findings from [ryanbr's TwitchAdSolutions](https://github.com/ryanbr/TwitchAdSolutions). See the
[licence](LICENSE).
