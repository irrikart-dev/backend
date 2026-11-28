// Lets Vercel's CDN answer public, user-independent GETs from its edge cache
// instead of waking the serverless function (and the database) every time.
// `s-maxage` is the CDN's fresh window; during `stale-while-revalidate` the
// CDN still answers instantly from cache while refreshing in the background.
// Browsers/apps never cache it themselves (max-age=0).
export const publicCache =
  (sMaxAge = 60, staleWhileRevalidate = 600) =>
  (req, res, next) => {
    res.set(
      'Cache-Control',
      `public, max-age=0, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`,
    );
    next();
  };
