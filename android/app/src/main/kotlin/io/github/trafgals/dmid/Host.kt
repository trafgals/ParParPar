package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.PersistableBundle
import android.os.PowerManager
import androidx.annotation.RequiresApi
import io.github.trafgals.dmid.core.Transfer

/**
 * Lets uploads and downloads go on when no screen of the app is to be seen, and tells how far they are in a
 * notification. From Android 14 on that is a job which the phone runs for its user, before that a service.
 */
class Host(private val app: App) {
	/** The job or the service, while it is there. */
	interface Place {
		fun show(notification: Notification)
		/** There is nothing left to do. */
		fun leave()
	}

	private val notes = app.getSystemService(NotificationManager::class.java)
	private var place: Place? = null
	/** What is known of the transfers: how they were, which files are still needed for them, and all of their files. */
	private val before = HashMap<Long, Transfer.State>()
	private var needed = needed(app.transfers.all)
	private var listed = app.transfers.all.map { it.place }.toSet()
	private val jobs = app.getSystemService(JobScheduler::class.java)
	/** Whether the job may use mobile data, and whether it is still to come. */
	private var asked: Boolean? = null
	private var coming = jobs.getPendingJob(JOB) != null

	init {
		notes.createNotificationChannel(NotificationChannel(GOING, app.getString(R.string.transfers), NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) })
		notes.createNotificationChannel(NotificationChannel(OVER, app.getString(R.string.transfers_over), NotificationManager.IMPORTANCE_DEFAULT))
		app.transfers.all.forEach { before[it.id] = it.state }
	}

	/** To be called after any change: of the transfers, the network, or whether the app can be seen. */
	fun update() {
		val all = app.transfers.all; val busy = all.any { it.active }
		app.transfers.open = busy && app.allowed && (app.visible || place != null)
		if(busy) {
			place?.show(going(all))
			if(app.visible) come()
		} else {
			place?.leave()
			if(coming) jobs.cancel(JOB)
			coming = false
		}
		for(t in all) if(before.put(t.id, t.state) != t.state && !app.visible && (t.state == Transfer.State.DONE || t.state == Transfer.State.FAILED)) notes.notify(FIRST + t.id.toInt(), over(t))
		if(app.visible) all.forEach { notes.cancel(FIRST + it.id.toInt()) }
		tidy(all)
	}

	/** A file is needed until it is uploaded, or for as long as its download is on the list. */
	private fun needed(all: List<Transfer>) = all.filter { !it.upload || it.state != Transfer.State.DONE }.map { it.place }.toSet()
	private fun tidy(all: List<Transfer>) {
		val now = needed(all); val places = all.map { it.place }.toSet()
		(needed - now).forEach(app.files::release)
		(listed - places).forEach { app.posters.remove(Posters.name(it)) }
		needed = now
		listed = places
	}
	/** Nobody wants to upload it after all. */
	fun release(file: String) { if(file !in needed(app.transfers.all)) app.files.release(file) }

	fun arrived(new: Place) {
		place = new
		coming = false
		new.show(going(app.transfers.all))
		update()
	}
	fun gone(old: Place) {
		if(place === old) place = null
		update()
	}

	/** Asks the phone for the job or the service, if it is not there. It allows that while the app can be seen. */
	private fun come() {
		if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) schedule()
		// Not with startForegroundService(): if the service is not there within 5 seconds, the phone ends the app, and a slow
		// one can take that long for the first page.
		else if(place == null) try { app.startService(Intent(app, TransferService::class.java)) } catch(e: IllegalStateException) { /* not now, then */ }
	}
	@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
	private fun schedule() {
		val mobile = app.store.mobile
		if(place != null && asked == mobile) return
		asked = mobile
		if(jobs.getPendingJob(JOB)?.extras?.getBoolean(MOBILE) == mobile) return
		// Not how much it is: if that seemed to take longer than a job may take, the phone would never start it. The network
		// has to be one that works, as in all that JobInfo makes itself, for example for NETWORK_TYPE_ANY.
		val network = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
		if(!mobile) network.addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
		coming = true
		jobs.schedule(JobInfo.Builder(JOB, ComponentName(app, TransferJob::class.java)).setUserInitiated(true).setRequiredNetwork(network.build())
			// When the network has gone away three times, the phone waits before it starts the job again, and longer after every
			// third time. Unless told otherwise it doubles the wait, up to five hours: on a train it would soon never be there.
			.setBackoffCriteria(10_000, JobInfo.BACKOFF_POLICY_LINEAR)
			.setExtras(PersistableBundle().apply { putBoolean(MOBILE, mobile) }).build())
	}

	private fun builder(channel: String, upload: Boolean) = Notification.Builder(app, channel).setSmallIcon(R.drawable.ic_notify).setColor(app.getColor(R.color.accent))
		.setContentIntent(PendingIntent.getActivity(app, if(upload) 1 else 2, Intent(app, HomeActivity::class.java).putExtra(HomeActivity.TAB, if(upload) R.id.tab_uploads else R.id.tab_downloads)
			.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))

	private fun going(all: List<Transfer>): Notification {
		val active = all.filter { it.active }; val texts = Texts(app)
		val first = active.firstOrNull { it.state == Transfer.State.WORKING } ?: active.firstOrNull()
		val waits = !app.allowed
		return builder(GOING, first?.upload ?: true).run {
			setOnlyAlertOnce(true)
			setOngoing(true)
			setShowWhen(false)
			setCategory(Notification.CATEGORY_PROGRESS)
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
			if(first != null) {
				setContentTitle(app.getString(if(first.upload) R.string.uploading else R.string.downloading, first.name))
				setContentText(if(waits) texts.waiting() else texts.short(first))
				if(first.state == Transfer.State.WORKING && !waits) setProgress(1000, (first.share * 1000).toInt(), first.phase == null)
				if(active.size > 1) setSubText(app.resources.getQuantityString(R.plurals.more_of_them, active.size - 1, active.size - 1))
				addAction(Notification.Action.Builder(null, app.getString(R.string.pause),
					PendingIntent.getBroadcast(app, 0, Intent(app, PauseReceiver::class.java), PendingIntent.FLAG_IMMUTABLE)).build())
			} else setContentTitle(app.getString(R.string.transfers))
			build()
		}
	}
	private fun over(t: Transfer): Notification = builder(OVER, t.upload).setAutoCancel(true).setContentTitle(t.name)
		.setContentText(if(t.state == Transfer.State.DONE) app.getString(if(t.upload) R.string.is_uploaded else R.string.is_saved) else t.problem).build()

	companion object {
		private const val GOING = "transfers"
		private const val OVER = "over"
		private const val JOB = 1
		private const val MOBILE = "mobile"
		const val NOTE = 1
		private const val FIRST = 100
	}
}

val Transfer.active get() = state == Transfer.State.WAITING || state == Transfer.State.WORKING

/** Before Android 14. It stays while it waits for a network, because later the phone would not let it come back. */
class TransferService : Service(), Host.Place {
	private val app get() = application as App
	private var awake: PowerManager.WakeLock? = null

	override fun onBind(intent: Intent?) = null
	override fun onStartCommand(intent: Intent?, flags: Int, id: Int): Int {
		app.host.arrived(this)
		return START_STICKY
	}
	@SuppressLint("WakelockTimeout") // it is let go when there is nothing to do, and with the service
	override fun show(notification: Notification) {
		try {
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(Host.NOTE, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(Host.NOTE, notification)
		} catch(e: IllegalStateException) { return stopSelf() } // the phone does not want that now
		if(app.allowed && awake == null) awake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dmid:transfers").apply { acquire() }
		else if(!app.allowed) sleep()
	}
	private fun sleep() {
		awake?.release()
		awake = null
	}
	override fun leave() {
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}
	override fun onDestroy() {
		sleep()
		app.host.gone(this)
	}
}

/** From Android 14 on. The phone ends it when the network is gone, and starts it again when there is one. */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
class TransferJob : JobService(), Host.Place {
	private val app get() = application as App
	private var params: JobParameters? = null

	override fun onStartJob(params: JobParameters): Boolean {
		this.params = params
		app.host.arrived(this)
		return this.params != null
	}
	override fun show(notification: Notification) { params?.let { setNotification(it, Host.NOTE, notification, JOB_END_NOTIFICATION_POLICY_REMOVE) } }
	override fun leave() {
		val params = params ?: return
		this.params = null
		jobFinished(params, false)
		app.host.gone(this)
	}
	override fun onStopJob(params: JobParameters): Boolean {
		this.params = null
		// Somebody has stopped it in the phone's list of what is going on.
		val stopped = params.stopReason == JobParameters.STOP_REASON_USER
		if(stopped) app.transfers.pause()
		app.host.gone(this)
		return !stopped
	}
}

/** The button of the notification. */
class PauseReceiver : android.content.BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) = (context.applicationContext as App).transfers.pause()
}
