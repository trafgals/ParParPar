# Without this, R8 merges classes, and adds casts to classes that older phones do not have. Media3 then crashes there:
# making a small version did on Android 11. android/test/casts.js looks for them.
-dontoptimize
