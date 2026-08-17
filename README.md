# Page Chat

* Firefox extension that ingests all the data from the current page and uses LLMs (via OpenRouter) to answer any questions we might have about the page
* Saves a log of past sessions and web pages as well
* I love this feature and use it often in my workflow, often to understand complex technical articles or blog posts or online textbooks
* Similar to Chrome's Ask Gemini extension/feature (NOTE: this extension doesn't save past sessions though)

## Upcoming Features

* Support image extraction of web pages with multi-modal support
* Allow for model selection in a drop-down menu
* Support pages with videos (e.g. lectures on YT)
  * Should automatically extract and transcribe video via yt-dlp API
* Support one-hop queries to extract info from embedded hyperlinks as well
* Look into performance improvements
  * Write some unit tests to verify prompt caching (via sticky sessions) works
