# Image Extractor

Pull every image from a web page, or crawl a whole website, at the highest resolution available. It handles JPG, PNG, WebP, AVIF, GIF, SVG and icons.

## Use it on a Mac
1. Install Node.js (one time only) from https://nodejs.org. Choose the **macOS Installer (.pkg)**.
2. Double-click **Start Image Extractor.command**. The app opens in your browser.
   - The first time, if macOS blocks it, right-click the file → **Open** → **Open**. On newer macOS versions you may need System Settings → Privacy & Security → **Open Anyway** instead.
3. Keep the Terminal window open while you use it. Close the window to stop the app.

## Put it online
1. Upload these files to a GitHub repository.
2. On https://render.com, click **New + → Web Service** and pick the repository. Set the Start Command to `node server.js` and the Instance Type to **Free**, then click **Deploy**.

On the free plan the site sleeps after 15 minutes with no visitors, and the next visit takes about a minute to load.

## Features
- **This page only** or **Whole site**: follows the site's links and sitemap, with limits you set on page count and link depth (up to 200 pages when hosted online)
- **Bulk URLs** and **Paste HTML** modes
- **HD upgrade**: turns thumbnail links into full-size originals for WordPress, Shopify, Cloudinary, Unsplash/imgix, Next.js, Wikipedia, Amazon, Google, Pinterest, Wix, Squarespace and more. It goes back to the original link automatically if a full-size one fails.
- Filters by format, size or text. Downloads single images or a ZIP, with optional conversion to JPG, PNG or WebP
- When hosted, blocks requests to private network addresses and rate-limits each visitor
