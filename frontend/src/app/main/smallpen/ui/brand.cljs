;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns app.main.smallpen.ui.brand
  (:require
   [app.main.smallpen.runtime :as runtime]
   [app.main.ui.ds.foundations.assets.raw-svg :as raw-svg :refer [raw-svg*]]
   [rumext.v2 :as mf]))

(mf/defc logo*
  [{:keys [class decorative]}]
  (if (runtime/enabled?)
    [:img {:src "/smallpen/brand/smallpen-mark.png"
           :class class
           :alt (if decorative "" "SmallPen")
           :draggable false}]
    [:> raw-svg* {:id raw-svg/penpot-logo-icon :class class}]))
