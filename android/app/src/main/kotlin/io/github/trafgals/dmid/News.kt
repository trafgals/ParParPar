package io.github.trafgals.dmid

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import androidx.core.content.IntentCompat
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.Update
import io.github.trafgals.dmid.core.Updates
import java.io.File
import java.io.IOException
import java.util.concurrent.CancellationException
import kotlin.concurrent.thread

/**
 * New versions of this app, from the signed library of whoever has made it. docs/dmid/PROTOCOL.md section 11. The phone
 * itself asks its user before it installs one, and only takes it if it is signed like the one that is there. For the main
 * thread. [App.watchers] are told when anything has changed.
 */
class News(private val app: App) {
	/** The new version, if there is one. */
	var found: Update? = null
		private set
	/** What is wrong, in words for the user. */
	var problem: String? = null
		private set
	/** Whether somebody has asked, and there is an answer. */
	var asked = false
		private set
	var looking = false
		private set
	/** How much of the new version is there, from 0 to 1. Null if it is not being fetched. */
	var share: Float? = null
		private set

	private val comeback = app.networks.Comeback()
	init { app.watchers.add { comeback.check() } }

	/** Where new versions come from, as text. */
	var source: String
		get() = app.store.updates ?: BuildConfig.UPDATES
		set(text) {
			if(text == source) return
			app.store.updates = text
			app.store.looked = 0
			found = null
			problem = null
			asked = false
			app.changed()
		}
	private val link: LibraryLink? get() = try { source.takeIf { it.isNotEmpty() }?.let(Link::parseAny) as? LibraryLink } catch(e: LinkException) { null }

	/** Looks for a new version: once a day by itself, or because somebody has [asked] for it. */
	fun look(asked: Boolean) {
		val link = link ?: return; val now = System.currentTimeMillis()
		if(looking || (!asked && (!app.online || now - app.store.looked in 0..DAY))) return
		val use = app.line.take() ?: return
		looking = true
		comeback.forget()
		comeback.begin()
		this.asked = false
		if(asked) problem = null
		app.changed()
		thread {
			val (new, why) = use.use { try { Pair(Updates.find(link, it.pool, SYSTEM, BuildConfig.VERSION_NAME), null) } catch(e: IOException) { Pair(null, e) } }
			app.main.post {
				looking = false
				if(link.id == this.link?.id) {
					if(why == null) {
						found = new
						app.store.looked = now
						this.asked = asked
					} else if(asked) problem = why.message ?: why.toString()
					// The phone may just have come into a network that did not lead anywhere yet.
					else comeback.plan { if(app.visible) look(false) }
				}
				app.changed()
			}
		}
	}

	/** Downloads the new version, and hands it to the phone. */
	fun install() {
		val update = found ?: return; val use = app.line.take() ?: return
		if(share != null) return
		share = 0f
		problem = null
		app.changed()
		thread {
			var told = 0
			val why = use.use {
				try {
					hand(Updates.fetch(update, File(app.filesDir, "update"), it.pool) { p ->
						val now = (p.done * 100 / p.total.coerceAtLeast(1)).toInt()
						if(now != told) {
							told = now
							app.main.post {
								if(share != null) share = now / 100f
								app.changed()
							}
						}
					})
					null
				} catch(e: IOException) { e } catch(e: CancellationException) { e } catch(e: SecurityException) { e }
			}
			if(why != null) Log.w("dmid", "Could not get the new version", why)
			app.main.post {
				// Until the phone says something, there is nothing to try again. See `told`.
				if(why != null) share = null
				problem = why?.run { message ?: toString() }
				app.changed()
			}
		}
	}
	private fun hand(file: File) {
		val installer = app.packageManager.packageInstaller
		for(old in installer.mySessions) installer.abandonSession(old.sessionId)
		val id = installer.createSession(PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
			setAppPackageName(app.packageName)
			setSize(file.length())
		})
		installer.openSession(id).use { session ->
			session.openWrite("app", 0, file.length()).use { out ->
				file.inputStream().use { it.copyTo(out) }
				session.fsync(out)
			}
			// The phone adds to it how things go.
			session.commit(PendingIntent.getBroadcast(app, id, Intent(app, InstallReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0).intentSender)
		}
	}
	/** What the phone says of the installation. If that has worked, this app is not running any more. */
	fun told(intent: Intent) {
		share = null
		when(intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
			PackageInstaller.STATUS_PENDING_USER_ACTION -> IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)?.let { app.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
			PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> {} // which its user has decided
			else -> problem = app.getString(R.string.not_installed, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "?")
		}
		app.changed()
	}

	private companion object {
		const val SYSTEM = "android"
		const val DAY = 24 * 3600_000L
	}
}

/** Only the phone's installer can reach it. */
class InstallReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) = (context.applicationContext as App).news.told(intent)
}
