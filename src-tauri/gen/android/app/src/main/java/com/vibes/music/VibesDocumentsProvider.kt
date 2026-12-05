package com.vibes.music

import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

class VibesDocumentsProvider : DocumentsProvider() {

    companion object {
        const val AUTHORITY = "com.vibes.music.documents"
        const val ROOT_ID = "vibes_cache"
        const val DOC_ID_ROOT = "vibes_root"

        private val DEFAULT_ROOT_PROJECTION = arrayOf(
            Root.COLUMN_ROOT_ID,
            Root.COLUMN_MIME_TYPES,
            Root.COLUMN_FLAGS,
            Root.COLUMN_ICON,
            Root.COLUMN_TITLE,
            Root.COLUMN_SUMMARY,
            Root.COLUMN_DOCUMENT_ID,
            Root.COLUMN_AVAILABLE_BYTES
        )

        private val DEFAULT_DOCUMENT_PROJECTION = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_LAST_MODIFIED,
            Document.COLUMN_FLAGS,
            Document.COLUMN_SIZE
        )
    }

    override fun onCreate(): Boolean = true

    private fun getBaseCacheDir(): File {
        val ctx = context ?: throw FileNotFoundException("No context")
        val dir = File(ctx.filesDir, "cache")
        if (!dir.exists()) {
            dir.mkdirs()
        }
        return dir
    }

    private fun resolveFileForDocId(documentId: String?): File {
        val base = getBaseCacheDir()
        if (documentId.isNullOrBlank() || documentId == DOC_ID_ROOT) {
            return base
        }
        val rel = documentId.removePrefix("cache:")
        val candidate = File(base, rel)
        val baseCanon = base.canonicalPath
        val candCanon = candidate.canonicalPath
        if (candCanon != baseCanon && !candCanon.startsWith(baseCanon + File.separator)) {
            throw FileNotFoundException("Invalid document path")
        }
        if (!candidate.exists()) {
            throw FileNotFoundException("Missing document: $documentId")
        }
        return candidate
    }

    private fun docIdForFile(file: File): String {
        val base = getBaseCacheDir()
        val baseCanon = base.canonicalPath
        val fileCanon = file.canonicalPath
        if (fileCanon == baseCanon) return DOC_ID_ROOT
        val rel = fileCanon.removePrefix(baseCanon + File.separator).replace(File.separatorChar, '/')
        return "cache:$rel"
    }

    private fun getMimeTypeForFile(file: File): String {
        if (file.isDirectory) return Document.MIME_TYPE_DIR
        return when (file.extension.lowercase()) {
            "m4a", "mp4", "m4b" -> "audio/mp4"
            "mp3" -> "audio/mpeg"
            "webm" -> "audio/webm"
            "ogg", "opus" -> "audio/ogg"
            "aac" -> "audio/aac"
            "flac" -> "audio/flac"
            "wav" -> "audio/wav"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "png" -> "image/png"
            "json" -> "application/json"
            else -> MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(file.extension.lowercase())
                ?: "application/octet-stream"
        }
    }

    private fun includeFile(cursor: MatrixCursor, file: File) {
        val docId = docIdForFile(file)
        val mime = getMimeTypeForFile(file)
        var flags = 0
        if (!file.isDirectory && file.canWrite()) {
            flags = flags or Document.FLAG_SUPPORTS_DELETE
        }
        if (file.isDirectory && file.canWrite()) {
            flags = flags or Document.FLAG_DIR_SUPPORTS_CREATE
        }
        val displayName = if (docId == DOC_ID_ROOT) "Vibes Offline Storage" else file.name
        val row = cursor.newRow()
        row.add(Document.COLUMN_DOCUMENT_ID, docId)
        row.add(Document.COLUMN_DISPLAY_NAME, displayName)
        row.add(Document.COLUMN_SIZE, if (file.isDirectory) 0L else file.length())
        row.add(Document.COLUMN_MIME_TYPE, mime)
        row.add(Document.COLUMN_LAST_MODIFIED, file.lastModified())
        row.add(Document.COLUMN_FLAGS, flags)
    }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_ROOT_PROJECTION)
        val base = try {
            getBaseCacheDir()
        } catch (_: Throwable) {
            return result
        }
        val row = result.newRow()
        row.add(Root.COLUMN_ROOT_ID, ROOT_ID)
        row.add(
            Root.COLUMN_FLAGS,
            Root.FLAG_LOCAL_ONLY or Root.FLAG_SUPPORTS_IS_CHILD
        )
        row.add(Root.COLUMN_ICON, R.mipmap.ic_launcher)
        row.add(Root.COLUMN_TITLE, "Vibes")
        row.add(Root.COLUMN_SUMMARY, "Offline Storage")
        row.add(Root.COLUMN_DOCUMENT_ID, DOC_ID_ROOT)
        row.add(Root.COLUMN_MIME_TYPES, "*/*")
        row.add(Root.COLUMN_AVAILABLE_BYTES, base.freeSpace)
        return result
    }

    override fun queryDocument(documentId: String?, projection: Array<out String>?): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        val file = resolveFileForDocId(documentId)
        includeFile(result, file)
        return result
    }

    override fun queryChildDocuments(
        parentDocumentId: String?,
        projection: Array<out String>?,
        sortOrder: String?
    ): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        val parent = resolveFileForDocId(parentDocumentId)
        val children = parent.listFiles()
            ?.filter { !it.name.startsWith(".") && !it.name.endsWith(".tmp") && !it.name.endsWith(".part") }
            ?.sortedByDescending { it.lastModified() }
            ?: emptyList()
        for (child in children) {
            includeFile(result, child)
        }
        return result
    }

    override fun isChildDocument(parentDocumentId: String?, documentId: String?): Boolean {
        return try {
            val parent = resolveFileForDocId(parentDocumentId).canonicalPath
            val child = resolveFileForDocId(documentId).canonicalPath
            child == parent || child.startsWith(parent + File.separator)
        } catch (_: Throwable) {
            false
        }
    }

    override fun getDocumentType(documentId: String?): String {
        val file = resolveFileForDocId(documentId)
        return getMimeTypeForFile(file)
    }

    override fun deleteDocument(documentId: String?) {
        val file = resolveFileForDocId(documentId)
        if (docIdForFile(file) == DOC_ID_ROOT) {
            throw FileNotFoundException("Cannot delete root")
        }
        if (!file.deleteRecursively()) {
            throw FileNotFoundException("Failed deleting $documentId")
        }
    }

    override fun openDocument(
        documentId: String?,
        mode: String?,
        signal: CancellationSignal?
    ): ParcelFileDescriptor {
        val file = resolveFileForDocId(documentId)
        val accessMode = ParcelFileDescriptor.parseMode(mode ?: "r")
        return ParcelFileDescriptor.open(file, accessMode)
    }
}
