# Changelog

## 1.8.0

- **A picture laid over the one you want is passed over.** Sites put a see-through pixel, a blank sheet, a watermark or a frame over a photograph so that saving it saves the wrong thing. Snaffle now saves the photograph behind, and the message says so: `Saved ... (from behind an overlay)`.
- A picture on top is passed over only when another picture or a video lies behind most of it, and the top one is a few pixels stretched out, nearly all see-through, or see-through where the pointer is. A sharp picture over a blurred backdrop, a logo on a textured card and a cover over a video are saved as they were.
- The top picture's pixels are looked at only at the moment of a save. Moving the pointer fetches nothing. A JPEG is never looked at: it cannot be see-through.
- Saving a whole post leaves out a spacer stretched over its pictures.
- Not covered: the right-click "Save with Snaffle" item, which is handed the top picture by Chrome and still saves that.
- Fixed: closing a tab while its "Saved" message for a video was still up showed that message a second time in the tab that came to the front. It is still shown again after a reload, and a video that finishes after its tab was closed is still reported in the tab in front.

## 1.7.0

- **Keep a site active.** A site you put on the list is never told that you switched tab, covered or minimised the window, clicked into another program or moved the pointer off the page: it reads as visible and focused whenever it asks, and the events that say otherwise are stopped before it hears them. Video that pauses itself when you look away keeps playing. A switch in the toolbar popup adds the site you are on; the list itself is on the options page. Nothing is kept active until it is listed.
- It applies to the listed sites only, through one small file Chrome loads ahead of the page's own scripts. That file has no access to the extension.
- Snaffle's own messages on a site kept active still wait for you while its tab is in the background.
- What it cannot do: change how Chrome itself slows a tab that is not in front, or hide anything from a site that checks from its server.
- The names of the sites on the list are part of your settings, so with Chrome sync on they are stored with your Google account like the rest. The privacy policy says so.

## 1.6.0

- **A stalled video download recovers by itself.** A connection that stays open and stops sending is noticed. The message says the download has stalled, the request is dropped and asked for again from the byte it had reached, and the tries are counted in the message. After five tries with nothing arriving it ends with a reason. This covers Instagram video and playlist streams alike.
- **The outcome of a video download always reaches you.** It stays up for fifteen seconds, its time only runs while the page is in front, it is shown again if the page is reloaded or moves on while it is up, and it goes to the tab you are looking at if the one that asked has been closed.
- **The right video in a post of several.** Instagram loads the slides next to the one on show, so the video asked for last was often the wrong one and the save was marked a best guess. The video is now matched to its files by its exact length, read from the start of each file, and by its shape.
- **Files are named for what they hold.** The extension comes from the file's first bytes, not from its address or what the server calls it, so WebP served as `.png` is saved as `.webp`.
- **One key saves a whole post** (`Alt + A`, changeable in settings). On a post with several slides Snaffle steps through them all, saves each picture and video, numbers the files by slide, and puts the post back on the slide it was showing. On a post without slides it saves every picture and video in the post.
- Up to two videos are rebuilt at once; the rest wait their turn.
- A rebuilt video is only saved once all of it has arrived: its size is checked against the file's own index.
- A test now checks that a file still arriving is never present under its finished name (Chrome keeps it under a `.crdownload` name until it is complete).

## 1.5.1

- Rebuilt videos, screenshots and pictures held in the page were saved loose in Downloads under a random name, while the message gave the name and folder they should have had. They now go where the message says. Direct picture downloads were not affected.
- When a file of the same name is already there and Chrome adds a number, the message gives the name the file really got.

## 1.5.0

- Instagram video. A post's picture and sound, which Instagram serves as two separate files, are fetched whole and merged into one MP4, at the best quality the post has.
- Pointing at a video that has a cover picture lying over it now saves the video, not the cover.
- A page that made it look as if the pointer had left no longer answers a save with "No image or video under the cursor".
- Files saved from Instagram are named after the account and the post.

## 1.4.1

- Screenshots of pages that are very wide as well as tall are split into shorter pieces, so they no longer need an enormous canvas.
- A paused capture gives up after three minutes in all, not three minutes since the tab was last looked at.
- The results page no longer reports a large screenshot as lost while it is still arriving.
- A message that a page had removed could be dismissed early when it was shown again. Fixed.
- Development: ESLint, tests run on GitHub for every push, and a recorded demo in the README.

## 1.4.0

- The full-page screenshot was rewritten. Fixed headers and footers appear once each; pages that scroll inside a box are captured in full; switching tabs pauses the capture; pages that grow as they scroll are followed; very tall pages become several images; the pixel ratio is measured rather than assumed.
- A screenshot opens on a page of its own, to be saved as PNG, JPEG or PDF, or copied. Saving straight away is still an option.
- A capture can be cancelled, from its message or with Escape.

## 1.3.1

The first packaged release.

- Saves the image or video under the pointer by key or click, choosing the largest version the page offers and falling back when a site refuses.
- Rebuilds streamed (HLS) video into one MP4 with its sound, using the bundled Mediabunny library.
- Full-page screenshots and a list of all the media on a page for bulk download.
- Options page, popup, messages with progress and cancel, keyboard and screen-reader support.
