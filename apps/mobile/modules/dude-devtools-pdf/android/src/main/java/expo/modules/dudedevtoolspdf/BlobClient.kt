package expo.modules.dudedevtoolspdf

import android.graphics.Bitmap
import android.net.http.SslError
import android.webkit.HttpAuthHandler
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Forwards every callback the React Native WebView relies on to the client it replaced and adds only `shouldInterceptRequest`: the one blob URL is answered from the file, every other http or https
 * request gets an empty 403 and never reaches the network, and anything else (the page's own `about:blank` and `data:` and `blob:` loads) goes to the original client.
 */
class BlobClient(val original: WebViewClient, private val server: BlobServer) : WebViewClient() {
  override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
    if (server.matches(request)) return server.serve(request)
    if (BlobUrl.isNetwork(request.url.scheme)) return server.refuse()
    return original.shouldInterceptRequest(view, request)
  }

  override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) = original.onPageStarted(view, url, favicon)
  override fun onPageFinished(view: WebView, url: String?) = original.onPageFinished(view, url)
  override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) = original.doUpdateVisitedHistory(view, url, isReload)
  @Deprecated("deprecated in the platform") override fun shouldOverrideUrlLoading(view: WebView, url: String?): Boolean = original.shouldOverrideUrlLoading(view, url)
  override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = original.shouldOverrideUrlLoading(view, request)
  override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String?, realm: String?) = original.onReceivedHttpAuthRequest(view, handler, host, realm)
  override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) = original.onReceivedSslError(view, handler, error)
  override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) = original.onReceivedError(view, request, error)
  override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) = original.onReceivedHttpError(view, request, errorResponse)
  override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean = original.onRenderProcessGone(view, detail)
  override fun onLoadResource(view: WebView, url: String?) = original.onLoadResource(view, url)
}
