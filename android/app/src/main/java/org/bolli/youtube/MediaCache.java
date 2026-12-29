package org.bolli.youtube;

import android.content.Context;

import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;

import java.io.File;

/** Process-wide singleton Media3 SimpleCache bounded to 40 MB (within 25-50 MB), shared across player loads and
 * released cleanly on stop/destroy. */
final class MediaCache {
    private static final String DIR_NAME = "bolli-media-cache";
    private static final long MAX_CACHE_BYTES = 40L * 1024L * 1024L;

    private static SimpleCache instance;
    private static StandaloneDatabaseProvider database;

    private MediaCache() {}

    static synchronized SimpleCache get(Context context) {
        if (instance == null) {
            Context app = context.getApplicationContext();
            File dir = new File(app.getCacheDir(), DIR_NAME);
            database = new StandaloneDatabaseProvider(app);
            instance = new SimpleCache(dir, new LeastRecentlyUsedCacheEvictor(MAX_CACHE_BYTES), database);
        }
        return instance;
    }

    static DataSource.Factory wrap(Context context, DataSource.Factory upstream) {
        final Context app = context.getApplicationContext();
        return () -> new CacheDataSource.Factory()
                .setCache(get(app))
                .setUpstreamDataSourceFactory(upstream)
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
                .createDataSource();
    }

    static synchronized void release() {
        if (instance != null) {
            try {
                instance.release();
            } catch (RuntimeException ignored) {
                // Best-effort release on stop/teardown
            }
            instance = null;
        }
        database = null;
    }
}
