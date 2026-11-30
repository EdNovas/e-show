package com.ednovas.donguatv;

import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private int statusBarHeight = 0;
    private ViewGroup webViewParent = null;
    // 📱 Android 15 (API 35) 及以上版本强制 Edge-to-Edge，需要手动添加 padding
    private boolean needsManualPadding = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 📺 返回键(遥控器 / 手机返回键 / 侧滑返回)都走这里,见 handleBack()。
        //    用 OnBackPressedCallback 而不是重写 onBackPressed():安卓 16 起(targetSdk 36)系统不再调 onBackPressed()
        backCallback = new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleBack();
            }
        };
        getOnBackPressedDispatcher().addCallback(this, backCallback);

        Window window = getWindow();
        
        // 设置状态栏背景色
        window.setStatusBarColor(0xFF141414);
        
        // 设置状态栏图标为浅色
        lightSystemBarIcons();
        
        // 📱 检测是否是 Android 15+ (API 35+)
        // Android 15+ 强制 Edge-to-Edge，需要手动处理 padding
        needsManualPadding = Build.VERSION.SDK_INT >= 35;
        
        if (needsManualPadding) {
            // 获取状态栏高度
            statusBarHeight = getStatusBarHeight();
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        
        // 获取 WebView 并设置其父容器的 padding
        WebView webView = getBridge().getWebView();
        if (webView != null && webView.getParent() instanceof ViewGroup) {
            webViewParent = (ViewGroup) webView.getParent();
            
            // 📱 只在 Android 15+ 上添加手动 padding
            if (needsManualPadding) {
                // 设置父容器的顶部 padding
                webViewParent.setPadding(
                    webViewParent.getPaddingLeft(),
                    statusBarHeight,
                    webViewParent.getPaddingRight(),
                    webViewParent.getPaddingBottom()
                );
                
                // 设置背景色与应用一致
                webViewParent.setBackgroundColor(0xFF141414);
            }
            
            // 添加 JavaScript 接口用于全屏控制（所有版本都需要）
            webView.addJavascriptInterface(new FullscreenInterface(), "AndroidFullscreen");
            // 网页靠 window.DgApp 认出「返回键能用的新版 App」(旧版只有 AndroidFullscreen,电视版会在界面上补「返回」按钮)
            webView.addJavascriptInterface(new AppInterface(), "DgApp");
        }
    }
    
    // 状态栏底色是深色(#141414),图标必须一直是浅色。Capacitor 8 自带的 SystemBars 按手机亮 / 暗主题定图标颜色
    // (手机用亮色主题 → 深色图标 → 时间、电量看不见),而且转屏 / 换主题时(Manifest 里 configChanges 自己处理)会再设一次 → 每次之后都改回来
    private void lightSystemBarIcons() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = window.getInsetsController();
            if (c != null) {
                c.setSystemBarsAppearance(0, WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } else {
            View decorView = window.getDecorView();
            int flags = decorView.getSystemUiVisibility();
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 26) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            decorView.setSystemUiVisibility(flags);
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        // SystemBars 在 onCreate 里排队设的样式比这里先跑,排在它后面再改回浅色
        getWindow().getDecorView().post(this::lightSystemBarIcons);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        lightSystemBarIcons();
    }

    // 获取状态栏高度（像素）
    private int getStatusBarHeight() {
        int result = 0;
        int resourceId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (resourceId > 0) {
            result = getResources().getDimensionPixelSize(resourceId);
        }
        // 如果获取失败，使用默认值
        if (result == 0) {
            result = (int) (24 * getResources().getDisplayMetrics().density);
        }
        return result;
    }
    
    // 进入全屏模式
    private void enterFullscreen() {
        runOnUiThread(() -> {
            // 📱 只在 Android 15+ 上移除手动添加的 padding
            if (needsManualPadding && webViewParent != null) {
                webViewParent.setPadding(0, 0, 0, 0);
            }
            
            // 隐藏状态栏和导航栏
            View decorView = getWindow().getDecorView();
            decorView.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            );
            
            // 锁定横屏
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        });
    }
    
    // 退出全屏模式
    private void exitFullscreen() {
        runOnUiThread(() -> {
            // 📱 只在 Android 15+ 上恢复手动添加的 padding
            if (needsManualPadding && webViewParent != null) {
                webViewParent.setPadding(
                    webViewParent.getPaddingLeft(),
                    statusBarHeight,
                    webViewParent.getPaddingRight(),
                    webViewParent.getPaddingBottom()
                );
            }
            
            // 显示状态栏
            View decorView = getWindow().getDecorView();
            int flags = decorView.getSystemUiVisibility();
            flags &= ~View.SYSTEM_UI_FLAG_FULLSCREEN;
            flags &= ~View.SYSTEM_UI_FLAG_HIDE_NAVIGATION;
            flags &= ~View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY;
            decorView.setSystemUiVisibility(flags);
            
            // 解锁屏幕方向
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        });
    }
    
    // JavaScript 接口类
    public class FullscreenInterface {
        @JavascriptInterface
        public void enter() {
            enterFullscreen();
        }
        
        @JavascriptInterface
        public void exit() {
            exitFullscreen();
        }
    }
    
    // 网页认 App 用的接口
    public class AppInterface {
        @JavascriptInterface
        public String version() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }
    }

    // ---------- 📺 返回键 ----------
    // 先问网页 window.__dgAppBack()(电视版、网页版自己定义):返回 'handled' = 网页处理了;'exit' = 退出 App;
    // 别的(没定义、出错、页面还没加载出来)= 按浏览器历史后退,退不了就退出 App。
    // 网页没定义 __dgAppBack 时照旧版的约定问 window.vueApp(showDetail → closeDetail()、searched → goHome())。
    // ⚠️ 这段 JS 是拼成一整行交给 WebView 的,里面绝对不能写 // 注释:2026-11-30 之前的版本第一行就是 // 注释,
    //    把后面全注释掉了,一直是语法错误 → 所有版本的 App 按返回键都没反应。改完跑 node scripts/apk-back-test.mjs
    static final String BACK_JS =
        "(function(){try{" +
        "var h=window.__dgAppBack;" +
        "if(typeof h==='function'){var r=h();return r==null?'':String(r);}" +
        "var v=window.vueApp;" +
        "if(v&&v.showDetail&&typeof v.closeDetail==='function'){" +
        "if(typeof dp!=='undefined'&&dp&&dp.fullScreen){try{dp.fullScreen.cancel('web');}catch(e){}}" +
        "v.closeDetail();return 'handled';}" +
        "if(v&&v.searched&&typeof v.goHome==='function'){v.goHome();return 'handled';}" +
        "return v?'exit':'history';" +
        "}catch(e){return 'history';}})()";

    private OnBackPressedCallback backCallback;
    private int backGen = 0;           // 网页卡住时作废还没回话的那几次
    private int backPending = 0;       // 问了网页、还没回话的次数
    private long backPendingSince = 0;

    private void handleBack() {
        final WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            exitApp();
            return;
        }
        long now = SystemClock.uptimeMillis();
        // 上一次问网页过了 2 秒还没回话(网页卡死 / 白屏):这一下直接按浏览器历史退,退不了就退出 —— 不能让人困在里面
        if (backPending > 0 && now - backPendingSince > 2000) {
            backGen++;
            backPending = 0;
            historyOrExit(webView);
            return;
        }
        if (backPending == 0) backPendingSince = now;
        backPending++;
        final int gen = backGen;
        webView.evaluateJavascript(BACK_JS, result -> {
            if (gen != backGen) return;
            if (backPending > 0) backPending--;
            String r = result == null ? "" : result.replace("\"", "");
            if ("handled".equals(r)) return;
            if ("exit".equals(r)) {
                exitApp();
                return;
            }
            historyOrExit(webView);
        });
    }

    private void historyOrExit(WebView webView) {
        if (webView.canGoBack()) webView.goBack();
        else exitApp();
    }

    // 系统默认的返回:安卓 11 及以下关掉 App,12 起退到后台
    private void exitApp() {
        if (backCallback != null) backCallback.setEnabled(false);
        getOnBackPressedDispatcher().onBackPressed();
        if (backCallback != null) backCallback.setEnabled(true);
    }
}

