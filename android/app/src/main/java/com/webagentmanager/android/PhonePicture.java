package com.webagentmanager.android;

import android.accessibilityservice.AccessibilityService;
import android.annotation.TargetApi;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;

import org.json.JSONArray;

import java.util.List;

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

    // 카드 정보와 비밀번호 칸(boxes), 읽은 창(windows)의 바깥을 칠해 가린다. boxes는 줄인 사진의 자리다.
    @TargetApi(Build.VERSION_CODES.R)
    static Bitmap hide(Bitmap picture, JSONArray boxes, List<Rect> windows, double scale) {
        Bitmap painted = picture.isMutable() ? picture : picture.copy(Bitmap.Config.ARGB_8888, true);
        if (painted != picture) picture.recycle();
        Canvas canvas = new Canvas(painted);
        Paint paint = new Paint();
        paint.setColor(Color.DKGRAY);
        for (int index = 0; boxes != null && index < boxes.length(); index++) {
            JSONArray box = boxes.optJSONArray(index);
            if (box != null) canvas.drawRect(box.optInt(0), box.optInt(1), box.optInt(2), box.optInt(3), paint);
        }
        canvas.save();
        for (Rect window : windows) canvas.clipOutRect((float) (window.left * scale), (float) (window.top * scale), (float) (window.right * scale), (float) (window.bottom * scale));
        canvas.drawColor(Color.DKGRAY);
        canvas.restore();
        return painted;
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
