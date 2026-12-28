package io.github.trafgals.dmid

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.HandlerThread
import android.os.OperationCanceledException
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.SystemClock
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Log
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.Shelves
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

/**
 * Shows libraries as folders in the phone's own app for files, and wherever an app lets its user choose a file. Those that
 * are opened are read from Usenet while the other app reads them. The names are in [Shelves].
 */
class LibrariesProvider : DocumentsProvider() {
	private val app: App get() = (context!!.applicationContext as App).also { it.ready.await() }

	override fun onCreate() = true

	override fun queryRoots(projection: Array<String>?): Cursor {
		val all = MatrixCursor(projection ?: ROOT)
		all.setNotificationUri(context!!.contentResolver, DocumentsContract.buildRootsUri(authority(context!!)))
		if(app.shelves.links.isNotEmpty() && app.store.server != null) all.newRow().add(Root.COLUMN_ROOT_ID, ROOT_ID).add(Root.COLUMN_DOCUMENT_ID, Shelves.TOP).add(Root.COLUMN_TITLE, app.getString(R.string.app_name))
			.add(Root.COLUMN_SUMMARY, app.getString(R.string.files_of)).add(Root.COLUMN_ICON, R.mipmap.ic_launcher).add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_IS_CHILD or Root.FLAG_SUPPORTS_SEARCH)
		return all
	}

	private fun MatrixCursor.add(n: Shelves.Node) {
		newRow().add(Document.COLUMN_DOCUMENT_ID, n.id).add(Document.COLUMN_DISPLAY_NAME, Library.oneLine(n.name).ifEmpty { app.getString(R.string.app_name) })
			.add(Document.COLUMN_MIME_TYPE, type(n)).add(Document.COLUMN_SIZE, if(n.folder) null else n.length).add(Document.COLUMN_LAST_MODIFIED, n.time.takeIf { it > 0 }).add(Document.COLUMN_FLAGS, 0)
	}
	private fun type(n: Shelves.Node) = if(n.folder) Document.MIME_TYPE_DIR else Files.typeOf(n.name)
	/** For other apps, everything that is not there or cannot be read is a file that was not found. They only see the text. */
	private fun <T> now(signal: CancellationSignal? = null, work: (wanted: () -> Boolean) -> T): T {
		val until = SystemClock.elapsedRealtime() + PATIENCE
		try { return work { SystemClock.elapsedRealtime() < until && signal?.isCanceled != true } } catch(e: IOException) {
			throw FileNotFoundException(e.message).initCause(e)
		} catch(e: CancellationException) {
			signal?.throwIfCanceled()
			throw FileNotFoundException(app.getString(R.string.files_slow)).initCause(e)
		}
	}

	override fun isChildDocument(parent: String, child: String) = app.shelves.isIn(parent, child)
	override fun getDocumentType(id: String): String = type(now { app.shelves.node(id, it) })
	override fun queryDocument(id: String, projection: Array<String>?): Cursor = MatrixCursor(projection ?: DOCUMENT).also { it.add(now { wanted -> app.shelves.node(id, wanted) }) }
	override fun queryChildDocuments(parent: String, projection: Array<String>?, order: String?): Cursor =
		soon("in $parent", DocumentsContract.buildChildDocumentsUri(authority(context!!), parent), projection, { app.resources.getQuantityString(R.plurals.files_most, it, it) }) { app.shelves.list(parent, it) }
	override fun querySearchDocuments(root: String, query: String, projection: Array<String>?): Cursor =
		soon("find $query", DocumentsContract.buildSearchDocumentsUri(authority(context!!), root, query), projection, { app.getString(R.string.files_more) }) { app.shelves.search(query, MOST_FOUND, SEARCH, it) }

	// --- Lists ---

	/** A list that is being read, or was a moment ago. [told]: whoever asked for it has to be told when it is there. */
	private class Answer(val task: FutureTask<Shelves.Listed>) {
		var told = false
		var over = 0L
	}
	private val answers = LinkedHashMap<String, Answer>() // guarded by itself
	private val threads = Executors.newFixedThreadPool(3) { Thread(it, "libraries").apply { isDaemon = true } }

	/**
	 * What comes from Usenet can take a while, and the phone ends an app that keeps its app for files waiting. So after a
	 * moment that gets an empty list which says that there is more to come, and asks again when it is told so. [cut]: what
	 * to say if that is not all.
	 */
	private fun soon(key: String, uri: Uri, projection: Array<String>?, cut: (count: Int) -> String, work: (wanted: () -> Boolean) -> Shelves.Listed): Cursor {
		val out = MatrixCursor(projection ?: DOCUMENT); val about = Bundle()
		out.setNotificationUri(context!!.contentResolver, uri)
		out.extras = about
		val answer = synchronized(answers) {
			answers.values.removeAll { it.over > 0 && SystemClock.elapsedRealtime() - it.over > KEEP }
			answers.getOrPut(key) {
				lateinit var new: Answer
				new = Answer(FutureTask { work { synchronized(answers) { answers[key] === new } } })
				threads.execute {
					new.task.run()
					synchronized(answers) {
						new.over = SystemClock.elapsedRealtime()
						if(new.told) context!!.contentResolver.notifyChange(uri, null)
					}
				}
				new
			}.also { while(answers.size > LISTS) answers.remove(answers.keys.first()) }
		}
		try {
			val listed = answer.task.get(MOMENT, TimeUnit.MILLISECONDS)
			for(n in listed.nodes) out.add(n)
			if(listed.cut) about.putString(DocumentsContract.EXTRA_INFO, cut(listed.nodes.size))
		} catch(e: TimeoutException) {
			about.putBoolean(DocumentsContract.EXTRA_LOADING, true)
			synchronized(answers) {
				// It may have come just now.
				if(answer.over > 0) context!!.contentResolver.notifyChange(uri, null)
				answer.told = true
			}
		} catch(e: ExecutionException) {
			// Whoever asks again wants to know whether it works now.
			synchronized(answers) { if(answers[key] === answer) answers.remove(key) }
			about.putString(DocumentsContract.EXTRA_ERROR, if(e.cause is CancellationException) app.getString(R.string.files_slow) else e.cause?.message ?: e.toString())
		}
		return out
	}

	// --- Files ---

	override fun openDocument(id: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
		if(mode != "r") throw FileNotFoundException(app.getString(R.string.files_only_read))
		val node = now(signal) { app.shelves.node(id, it) }
		if(node.folder) throw FileNotFoundException(node.name)
		val link = node.link ?: return ParcelFileDescriptor.open(File(app.cacheDir, "empty").apply { writeBytes(ByteArray(0)) }, ParcelFileDescriptor.MODE_READ_ONLY)
		val file = now(signal) { app.shelves.open(link) }; val thread = HandlerThread("reads").apply { start() }
		KeepJob.begin(app)
		return try {
			app.getSystemService(StorageManager::class.java).openProxyFileDescriptor(ParcelFileDescriptor.MODE_READ_ONLY, object : ProxyFileDescriptorCallback() {
				override fun onGetSize() = file.length
				override fun onRead(from: Long, size: Int, to: ByteArray): Int = try { file.read(from, to, size) } catch(e: Exception) {
					Log.w("dmid", "read", e)
					throw ErrnoException("read", OsConstants.EIO, e)
				}
				override fun onRelease() {
					file.close()
					thread.quitSafely()
					KeepJob.end(app)
				}
			}, Handler(thread.looper))
		} catch(e: IOException) {
			file.close()
			thread.quitSafely()
			KeepJob.end(app)
			throw FileNotFoundException(e.message).initCause(e)
		}
	}

	companion object {
		private const val ROOT_ID = "libraries"
		/** How long another app waits for one file, in ms */
		private const val PATIENCE = 20_000L
		/** The phone's app for files gives up after 20 seconds, but shows nothing until there is an answer. */
		private const val MOMENT = 1_500L
		private const val KEEP = 60_000L
		private const val LISTS = 12
		private const val SEARCH = 15_000L
		private const val MOST_FOUND = 300
		private val ROOT = arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_SUMMARY, Root.COLUMN_ICON, Root.COLUMN_FLAGS)
		private val DOCUMENT = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS)

		fun authority(context: Context) = context.packageName + ".libraries"
		/** There are other libraries to show, or none any more. */
		fun changed(context: Context) {
			context.contentResolver.notifyChange(DocumentsContract.buildRootsUri(authority(context)), null)
			context.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority(context), Shelves.TOP), null)
		}
	}
}

/**
 * Does nothing but keep this app awake while another one has a file open. Some players only pass the open file on to the
 * phone's own player, and then nobody seems to need this app any more: newer phones would let it sleep, and the film stops.
 */
class KeepJob : JobService() {
	override fun onStartJob(params: JobParameters): Boolean {
		if(open.get() == 0) return false
		running = Pair(this, params)
		return true
	}
	override fun onStopJob(params: JobParameters): Boolean {
		running = null
		return open.get() > 0
	}

	companion object {
		private const val ID = 4
		private val open = AtomicInteger()
		@Volatile private var running: Pair<KeepJob, JobParameters>? = null

		fun begin(app: App) {
			if(open.getAndIncrement() > 0) return
			val jobs = app.getSystemService(JobScheduler::class.java); fun job() = JobInfo.Builder(ID, ComponentName(app, KeepJob::class.java))
			if(Build.VERSION.SDK_INT < Build.VERSION_CODES.S || jobs.schedule(job().setExpedited(true).build()) != JobScheduler.RESULT_SUCCESS) jobs.schedule(job().setOverrideDeadline(0).build())
		}
		fun end(app: App) {
			if(open.decrementAndGet() > 0) return
			app.main.post {
				if(open.get() > 0) return@post
				val (job, params) = running ?: return@post app.getSystemService(JobScheduler::class.java).cancel(ID)
				running = null
				job.jobFinished(params, false)
			}
		}
	}
}
