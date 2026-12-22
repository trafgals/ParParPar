package io.github.trafgals.dmid

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Server
import kotlin.concurrent.thread

class SettingsActivity : Activity() {
	private var resumed = false
	private var works = false // the server does, so go on to the video

	private fun field(id: Int): EditText = findViewById(id)
	private fun text(id: Int): String = field(id).text.toString()

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		setContentView(R.layout.settings)
		val tls = findViewById<CheckBox>(R.id.tls)
		if(state == null) {
			val s = Store(this).server
			field(R.id.host).setText(s?.host ?: "")
			field(R.id.port).setText("${s?.port ?: 563}")
			field(R.id.user).setText(s?.user ?: "")
			field(R.id.pass).setText(s?.pass ?: "")
			field(R.id.connections).setText("${s?.connections ?: Store.DEFAULT_CONNECTIONS}")
			tls.isChecked = s?.tls ?: true
		}
		tls.setOnClickListener {
			val (usual, other) = if(tls.isChecked) Pair("563", "119") else Pair("119", "563")
			if(text(R.id.port) == other) field(R.id.port).setText(usual)
		}
		findViewById<Button>(R.id.save).setOnClickListener { save(tls.isChecked) }
	}

	private fun save(tls: Boolean) {
		val status = findViewById<TextView>(R.id.status)
		val server = try {
			Server(text(R.id.host).trim(), text(R.id.port).toIntOrNull() ?: 0, tls, text(R.id.user).trim(), text(R.id.pass),
				text(R.id.connections).toIntOrNull() ?: 0)
		} catch(e: IllegalArgumentException) {
			status.text = e.message
			return
		}
		Store(this).save(server)
		val button = findViewById<Button>(R.id.save)
		button.isEnabled = false
		status.setText(R.string.testing)
		thread {
			val problem = Pool(server, 10000).use { try { it.check(); null } catch(e: NntpException) { e.message } }
			runOnUiThread {
				if(isDestroyed) return@runOnUiThread
				button.isEnabled = true
				status.text = if(problem == null) getString(R.string.works) else getString(R.string.saved_but, problem)
				works = problem == null
				if(resumed) goOn()
			}
		}
	}

	/** To the video, if the viewer came here on the way to one. Not while another app is in front. */
	private fun goOn() {
		val link = intent.getStringExtra(MainActivity.LINK)
		if(!works || link == null) return
		startActivity(Intent(this, PlayerActivity::class.java).putExtra(MainActivity.LINK, link))
		finish()
	}

	override fun onResume() {
		super.onResume()
		resumed = true
		goOn()
	}

	override fun onPause() {
		resumed = false
		super.onPause()
	}
}
