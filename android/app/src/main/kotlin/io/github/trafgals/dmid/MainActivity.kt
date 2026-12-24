package io.github.trafgals.dmid

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * What the app's icon stands for. If the app is still there, it is shown as it was left, and mostly Android does that
 * without starting this. [HomeActivity] itself would close everything above it: that is right for links from elsewhere.
 */
class MainActivity : Activity() {
	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		if(isTaskRoot) startActivity(Intent(this, HomeActivity::class.java))
		finish()
	}
}
