;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.
;;
;; Copyright (c) KALEIDOS SUBSIDIARY SL

(ns app.main.smallpen.wasm.scene
  "Browser-free shape serialization for the headless exporter: the counterpart
  of `app.render-wasm.api/set-object`, which cannot be reused directly because
  its namespace pulls React/DOM/store. Only the call sequencing lives here —
  every byte layout comes from the shared serializers, so the bytes sent to
  WASM are the editor's.

  Covers everything except svg-raw. Image bytes and fonts are provisioned
  separately by `app.renderer.wasm`."
  (:require
   [app.common.render-wasm.api.props :as props]
   [app.common.render-wasm.api.select :as select]
   [app.main.smallpen.wasm.text :as text]
   [app.common.render-wasm.helpers :as h]
   [app.common.render-wasm.serialize-shape :as serialize-shape]
   [app.common.render-wasm.wasm :as wasm]))

(defn- write-host-properties!
  [prepared opts]
  (props/write-shape-fills! (when-not (and (:for-export opts) (:hide-fill-on-export prepared))
                              (:fills prepared)))
  (when-not (= :group (:type prepared))
    (props/write-shape-strokes! (:strokes prepared)))
  (when (= :text (:type prepared))
    (text/set-shape-text! (:content prepared))))

(defn set-shape!
  "Serializes a single shape into the WASM design state. The host-independent
  properties (base props, children, blur, shadows, svg-attrs, mask, bool-type,
  path geometry, grow-type) go through the shared `serialize-shape` — the same
  code the workspace's `set-object` uses, so the two can't drift. Only the
  host-specific parts are handled here: fills/strokes (image bytes are provisioned
  separately) and text content (fonts provisioned separately)."
  [shape]
  (write-host-properties! (serialize-shape/serialize-shape shape) nil))

(def ^:const SPBS-ABI-VERSION 1)
(def ^:const SPBS-CAP-INTEGRATED-TX 1)
(def ^:const SPBS-CAP-DIRECT-DRAW 2)
(def ^:const SPBS-CAP-MULTI-OP 4)
(def ^:const SPBS-CAP-DIRTY-REPAINT 8)

(defn get-spbs-capabilities
  "Inspects the loaded WASM module for opt-in SPBS exports and ABI version.
  Returns `{:available false}` when absent or incompatible."
  []
  (let [^js module wasm/internal-module]
    (if (and (some? module)
             (fn? (unchecked-get module "_spbs_abi_version"))
             (fn? (unchecked-get module "_spbs_capabilities"))
             (fn? (unchecked-get module "_spbs_load"))
             (fn? (unchecked-get module "_spbs_execute"))
             (fn? (unchecked-get module "_spbs_read_receipt"))
             (fn? (unchecked-get module "_spbs_read_columns"))
             (fn? (unchecked-get module "_spbs_reset")))
      (let [abi  (unsigned-bit-shift-right (h/call module "_spbs_abi_version") 0)
            caps (unsigned-bit-shift-right (h/call module "_spbs_capabilities") 0)]
        (if (= abi SPBS-ABI-VERSION)
          {:available     (not (zero? (bit-and caps SPBS-CAP-INTEGRATED-TX)))
           :direct-draw   (not (zero? (bit-and caps SPBS-CAP-DIRECT-DRAW)))
           :multi-op      (not (zero? (bit-and caps SPBS-CAP-MULTI-OP)))
           :dirty-repaint (not (zero? (bit-and caps SPBS-CAP-DIRTY-REPAINT)))
           :abi-version   abi
           :capabilities  caps}
          {:available     false
           :direct-draw   false
           :multi-op      false
           :dirty-repaint false
           :abi-version   abi
           :capabilities  0}))
      {:available     false
       :direct-draw   false
       :multi-op      false
       :dirty-repaint false
       :abi-version   0
       :capabilities  0})))

(defn reset-spbs-session
  "Releases any resident SPBS session state inside the WASM module."
  []
  (let [^js module wasm/internal-module]
    (when (and (some? module)
               (fn? (unchecked-get module "_spbs_reset")))
      (h/call module "_spbs_reset"))))

(defn- prepare-export-shape
  [shape opts]
  (if (and (:for-export opts) (:hide-fill-on-export shape))
    (assoc shape :fills [])
    shape))

(defn serialize-scene!
  "Loads every shape of an `objects` map into the WASM design state. Resets the
  shapes pool first so repeated exports don't accumulate into the shared
  state. Order is irrelevant: shapes reference each other by id and the tree
  is resolved at render time."
  ([objects]
   (serialize-scene! objects nil))
  ([objects opts]
   (h/call wasm/internal-module "_init_shapes_pool" (count objects))
   (h/call wasm/internal-module "_begin_loading")
   (try
     (if (:include-layout? opts)
       (let [shapes     (mapv #(prepare-export-shape % opts) (vals objects))
             batch-opts (assoc opts :include-fills-strokes? true)]
         (doseq [shape (serialize-shape/serialize-shapes-batch shapes batch-opts)]
           (when (= :text (:type shape))
             (select/use-shape (:id shape))
             (text/set-shape-text! (:content shape)))))
       (run! set-shape! (vals objects)))
     (finally
       (h/call wasm/internal-module "_end_loading")))))
