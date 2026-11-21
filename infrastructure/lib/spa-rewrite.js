// CloudFront Function (viewer request) on each app's default behavior: an app route
// such as /products/12 has no file in the bucket, so it gets the app shell. Files
// (anything whose last segment has a dot) pass through unchanged.
// Done here rather than with distribution error pages, which would also turn the
// API's own 403 and 404 answers into index.html.
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.lastIndexOf(".") <= uri.lastIndexOf("/")) {
    request.uri = "/index.html";
  }
  return request;
}
