package io.github.trafgals.dmid

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.ImageFormat
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.core.view.updateLayoutParams
import io.github.trafgals.dmid.core.Codes
import io.github.trafgals.dmid.core.SyncLink
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

/** Reads the code that another device of the user shows. The link in it comes back as [Screen.SYNC]. */
class ScanActivity : Screen() {
	/** One of the phone's cameras. [turned]: how it is mounted, in degrees. */
	private class Eye(val id: String, val size: Size, val turned: Int, val focus: Int?)

	private val cameras by lazy { getSystemService(CameraManager::class.java) }
	private lateinit var root: View
	private lateinit var view: SurfaceView
	private lateinit var text: TextView
	private val eye by lazy { choose() }
	private var asked = false
	private var ready = false // the place for the picture
	private var resumed = false

	// All of these are there or none is.
	private var thread: HandlerThread? = null
	private var hand: Handler? = null
	private var reader: ImageReader? = null
	private var device: CameraDevice? = null

	/** Before that, the phone may refuse to say anything about its cameras. */
	private val allowed get() = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		asked = state?.getBoolean("asked") ?: false
		setContentView(R.layout.scan)
		setTitle(R.string.scan)
		root = findViewById(R.id.root)
		view = findViewById(R.id.view)
		text = findViewById(R.id.text)
		findViewById<View>(R.id.back).setOnClickListener { finish() }
		edgeToEdge { room, _ ->
			val edge = dp(12)
			findViewById<View>(R.id.over).setPadding(room.left + edge, room.top + edge, room.right + edge, room.bottom + edge)
		}
		view.holder.addCallback(object : SurfaceHolder.Callback {
			override fun surfaceCreated(holder: SurfaceHolder) {}
			override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
				ready = allowed && eye?.size?.let { it.width == width && it.height == height } ?: false
				if(ready) look()
			}
			override fun surfaceDestroyed(holder: SurfaceHolder) {
				ready = false
				rest()
			}
		})
		root.addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob -> if(r - l != or - ol || b - t != ob - ot) root.post { arrange() } }
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putBoolean("asked", asked)
	}
	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		arrange()
	}

	override fun onResume() {
		super.onResume()
		resumed = true
		if(allowed) {
			val eye = eye ?: return text.setText(R.string.scan_none)
			text.setText(R.string.scan_text)
			// If it happens to have this size already, nobody will say so again.
			if(view.holder.surface.isValid && view.holder.surfaceFrame.run { width() == eye.size.width && height() == eye.size.height }) ready = true
			view.holder.setFixedSize(eye.size.width, eye.size.height)
			arrange()
			look()
		} else if(asked) text.setText(R.string.scan_forbidden)
		else {
			asked = true
			requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA) // after which this is called again
		}
	}
	override fun onPause() {
		resumed = false
		rest()
		super.onPause()
	}

	/** The camera at the back if there is one, and pictures that are large enough for a code, but not much larger. */
	private fun choose(): Eye? = try {
		cameras.cameraIdList.mapNotNull { id ->
			val all = cameras.getCameraCharacteristics(id); val map = all.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return@mapNotNull null
			val shown = map.getOutputSizes(SurfaceHolder::class.java).orEmpty().toSet()
			val size = map.getOutputSizes(ImageFormat.YUV_420_888).orEmpty().filter { it in shown }.minByOrNull { abs(it.width * it.height - 1280 * 720) } ?: return@mapNotNull null
			val focus = all.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)?.firstOrNull { it == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE }
			Pair(all.get(CameraCharacteristics.LENS_FACING), Eye(id, size, all.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90, focus))
		}.let { all -> (all.firstOrNull { it.first == CameraCharacteristics.LENS_FACING_BACK } ?: all.firstOrNull())?.second }
	} catch(e: CameraAccessException) { null }

	/** The picture fills the screen, whatever its shape. */
	private fun arrange() {
		if(!allowed) return
		val eye = eye ?: return
		if(root.width == 0) return
		@Suppress("DEPRECATION") // the newer way is not there on older phones
		val held = windowManager.defaultDisplay.rotation * 90
		val (wide, high) = if((eye.turned - held) % 180 == 0) Pair(eye.size.width, eye.size.height) else Pair(eye.size.height, eye.size.width)
		val scale = max(root.width / wide.toFloat(), root.height / high.toFloat())
		view.updateLayoutParams<FrameLayout.LayoutParams> {
			width = (wide * scale).roundToInt()
			height = (high * scale).roundToInt()
			gravity = Gravity.CENTER
		}
	}

	@SuppressLint("MissingPermission") // only called with it
	private fun look() {
		if(!ready || !resumed || thread != null || !allowed) return
		val eye = eye ?: return
		val thread = HandlerThread("camera").also { it.start() }.also { this.thread = it }
		val hand = Handler(thread.looper).also { this.hand = it }
		val reader = ImageReader.newInstance(eye.size.width, eye.size.height, ImageFormat.YUV_420_888, 2).also { this.reader = it }
		reader.setOnImageAvailableListener({ r ->
			val picture = try { r.acquireLatestImage() } catch(e: IllegalStateException) { null } // it is over already
			// What it saw before a pause is not what somebody holds in front of it now.
			picture?.use(::read)?.let { found -> runOnUiThread { if(resumed && this.thread === thread) found(found) } }
		}, hand)
		try {
			cameras.openCamera(eye.id, object : CameraDevice.StateCallback() {
				override fun onOpened(camera: CameraDevice) = runOnUiThread {
					if(this@ScanActivity.thread !== thread) return@runOnUiThread camera.close()
					device = camera
					show(camera, listOf(view.holder.surface, reader.surface), eye, hand)
				}
				override fun onDisconnected(camera: CameraDevice) = lost(camera, null)
				override fun onError(camera: CameraDevice, error: Int) = lost(camera, error.toString())
				private fun lost(camera: CameraDevice, why: String?) {
					camera.close()
					runOnUiThread { if(this@ScanActivity.thread === thread) failed(why ?: "?") }
				}
			}, hand)
		} catch(e: CameraAccessException) { failed(e.message) } catch(e: SecurityException) { failed(e.message) } catch(e: IllegalArgumentException) { failed(e.message) }
	}
	private fun show(camera: CameraDevice, surfaces: List<Surface>, eye: Eye, hand: Handler) {
		val events = object : CameraCaptureSession.StateCallback() {
			override fun onConfigured(session: CameraCaptureSession) {
				try {
					val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
					surfaces.forEach(request::addTarget)
					if(eye.focus != null) request.set(CaptureRequest.CONTROL_AF_MODE, eye.focus)
					session.setRepeatingRequest(request.build(), null, hand)
				} catch(e: CameraAccessException) { tell(e) } catch(e: IllegalStateException) { tell(e) } // closed in the meantime
			}
			override fun onConfigureFailed(session: CameraCaptureSession) = runOnUiThread { if(device === camera) failed("?") }
			private fun tell(e: Exception) = runOnUiThread { if(device === camera) failed(e.message) }
		}
		try {
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) begin(camera, surfaces, events, hand)
			else @Suppress("DEPRECATION") camera.createCaptureSession(surfaces, events, hand)
		} catch(e: CameraAccessException) { failed(e.message) } catch(e: IllegalStateException) { failed(e.message) } catch(e: IllegalArgumentException) { failed(e.message) }
	}
	@RequiresApi(Build.VERSION_CODES.P)
	private fun begin(camera: CameraDevice, surfaces: List<Surface>, events: CameraCaptureSession.StateCallback, hand: Handler) =
		camera.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR, surfaces.map(::OutputConfiguration), { hand.post(it) }, events))

	private fun failed(why: String?) {
		Log.w("dmid", "Camera: $why")
		rest()
		text.text = getString(R.string.scan_failed, why ?: "?")
	}
	private fun rest() {
		device?.close()
		device = null
		reader?.close()
		reader = null
		hand = null
		thread?.quitSafely()
		thread = null
	}

	private fun read(picture: Image): String? {
		val light = picture.planes[0]; val stride = light.rowStride
		val all = ByteArray(stride * picture.height)
		light.buffer.run { get(all, 0, minOf(remaining(), all.size)) }
		return Codes.read(all, picture.width, picture.height, stride)
	}
	private fun found(code: String) {
		if(isFinishing) return
		if(!SyncLink.isOne(code)) return text.setText(R.string.scan_other)
		setResult(RESULT_OK, Intent().putExtra(SYNC, code))
		finish()
	}

	private companion object {
		const val CAMERA = 10
	}
}
