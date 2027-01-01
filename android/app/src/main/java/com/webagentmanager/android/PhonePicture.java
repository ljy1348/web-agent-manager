package com.webagentmanager.android;

import android.accessibilityservice.AccessibilityService;
import android.annotation.TargetApi;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.hardware.HardwareBuffer;
import android.os.Build;

// 찍은 화면을 줄이고, 앱이 찍기를 막아 까맣게 나온 것인지 본다(#372).
final class PhonePicture {
    private PhonePicture() {}

    @TargetApi(Build.VERSION_CODES.R)
    static Bitmap shrink(AccessibilityService.ScreenshotResult result, double scale) {
        try (HardwareBuffer buffer = result.getHardwareBuffer()) {
            Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
            if (hardware == null) return null;
            Bitmap copy = hardware.copy(Bitmap.Config.ARGB_8888, false);
            hardware.recycle();
            Bitmap small = Bitmap.createScaledBitmap(copy, Math.max(1, (int) Math.round(copy.getWidth() * scale)), Math.max(1, (int) Math.round(copy.getHeight() * scale)), true);
            if (small != copy) copy.recycle();
            return small;
        }
    }

    // 화면 찍기를 막은 앱은 그 창이 새까맣게 나온다. 위아래의 상태 표시줄과 조작 표시를 뺀 가운데가 모두 까만지 본다.
    static boolean isBlank(Bitmap picture) {
        int left = picture.getWidth() / 20;
        int top = picture.getHeight() * 15 / 100;
        int bottom = picture.getHeight() * 90 / 100;
        for (int y = top; y < bottom; y += 6) for (int x = left; x < picture.getWidth() - left; x += 6) {
            int color = picture.getPixel(x, y);
            if (Color.red(color) > 6 || Color.green(color) > 6 || Color.blue(color) > 6) return false;
        }
        return true;
    }
}
