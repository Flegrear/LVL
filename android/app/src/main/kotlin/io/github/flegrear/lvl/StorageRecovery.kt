package io.github.flegrear.lvl

import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

/** Local storage failure detection and the exact server-owned video cache namespace. */
internal object StorageRecovery {
    // SQLite and the server need some working room even after cache eviction.
    private const val MIN_FREE_BYTES = 8L * 1024 * 1024

    fun isLow(filesDir: File): Boolean = filesDir.usableSpace < MIN_FREE_BYTES

    fun reportsFull(message: String?): Boolean = message != null && (
        message.contains("ENOSPC", ignoreCase = true) ||
        message.contains("SQLITE_FULL", ignoreCase = true) ||
        message.contains("No space left on device", ignoreCase = true) ||
        message.contains("database or disk is full", ignoreCase = true))

    fun isFull(error: Throwable): Boolean = generateSequence(error) { cause ->
        cause.cause?.takeUnless { it === cause }
    }.take(16).any { reportsFull(it.message) || it.javaClass.simpleName == "SQLiteFullException" }

    /**
     * Caller must exclusively own the Node startup reservation, with no live child.
     * The server's TMPDIR and port determine this root; never clear filesDir/tmp,
     * lvl-data, the app directory, downloads, or any other port.
     */
    fun clearCachedVideos(filesDir: File, port: Int, stillOwned: () -> Boolean) {
        var root = filesDir.toPath().toRealPath()
        for (name in listOf("tmp", "lvl-public-torrents", "port-$port")) {
            check(stillOwned()) { "Storage recovery was retired" }
            root = root.resolve(name)
            val attrs = try {
                Files.readAttributes(root, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            } catch (_: NoSuchFileException) {
                return
            }
            if (!attrs.isDirectory || attrs.isSymbolicLink)
                throw IOException("Unexpected video cache directory")
        }
        // The default walk does not follow symbolic links inside this directory.
        // Remove an encountered link itself, never its target.
        Files.walkFileTree(root, object : SimpleFileVisitor<Path>() {
            override fun preVisitDirectory(dir: Path, attrs: BasicFileAttributes): FileVisitResult {
                check(stillOwned()) { "Storage recovery was retired" }
                return FileVisitResult.CONTINUE
            }

            override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                check(stillOwned()) { "Storage recovery was retired" }
                Files.deleteIfExists(file)
                return FileVisitResult.CONTINUE
            }

            override fun postVisitDirectory(dir: Path, error: IOException?): FileVisitResult {
                if (error != null) throw error
                check(stillOwned()) { "Storage recovery was retired" }
                Files.deleteIfExists(dir)
                return FileVisitResult.CONTINUE
            }
        })
    }
}
