;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns app.main.smallpen.headless
  "Node entry for the App projector and its existing CPU WASM exporter."
  (:require
   [app.common.fonts :as fonts]
   [app.common.geom.matrix :as matrix]
   [app.common.geom.rect :as rect]
   [app.common.geom.shapes :as shapes]
   [app.common.logging :as l]
   [app.common.math :as mth]
   [app.common.render-wasm.api.geometry :as geometry]
   [app.common.render-wasm.api.layout :as layout]
   [app.common.render-wasm.api.props :as props]
   [app.common.render-wasm.api.select :as select]
   [app.common.render-wasm.api.text-layout :as text-layout]
   [app.common.render-wasm.helpers :as h]
   [app.common.render-wasm.mem :as mem]
   [app.common.render-wasm.precision :as precision]
   [app.common.render-wasm.wasm :as wasm]
   [app.common.types.modifiers :as modifiers]
   [app.common.types.shape :as shape]
   [app.common.types.shape.layout :as ctl]
   [app.common.uuid :as uuid]
   [app.main.smallpen.projection :as projection]
   [app.main.smallpen.wasm.node :as engine]
   [app.main.smallpen.wasm.scene :as serialize]
   [app.render-wasm.api.enums]))

(defn initialize
  [module]
  (set! wasm/internal-module module)
  (h/call module "_init_headless" 0 0)
  (set! wasm/context-initialized? true))

(defn builtin-fonts
  []
  (clj->js fonts/local-fonts))

(defn error-details [error]
  (clj->js (ex-data error)))

(def ^:private catalog-families
  (into {} (map (juxt :id :variants)) fonts/catalog))

(defn- normalize-font
  [families span paragraph]
  (let [font-id (:font-id span (:font-id paragraph "sourcesanspro"))
        family (get families font-id (get catalog-families font-id (get families "sourcesanspro")))
        weight (:font-weight span (:font-weight paragraph "400"))
        style (:font-style span (:font-style paragraph "normal"))
        variant (fonts/closest-variant family weight style)]
    (fonts/with-variant-attributes span paragraph variant)))

(defn- normalize-content
  [families content]
  (update-in content [:children 0 :children]
             (fn [paragraphs]
               (mapv (fn [paragraph]
                       (let [normalized (normalize-font families paragraph {})]
                         (update normalized :children
                                 #(mapv (fn [span] (normalize-font families span normalized)) %))))
                     paragraphs))))

(defn- upload-resources
  [request]
  (engine/clear-fonts!)
  (doseq [face (array-seq (unchecked-get request "fonts"))]
    (engine/store-font! {:id (uuid/get-u32 (fonts/font-id->uuid (unchecked-get face "fontId")))
                         :fallback? (unchecked-get face "isFallback")
                         :emoji? (unchecked-get face "isEmoji")
                         :weight (unchecked-get face "weight")
                         :style (if (= "italic" (unchecked-get face "style")) 1 0)}
                        (unchecked-get face "bytes")))
  (doseq [image (array-seq (unchecked-get request "images"))]
    (let [id (uuid/parse (unchecked-get image "id"))
          bytes (if-let [svg (unchecked-get image "svg")]
                  (let [svg-shape (shape/setup-shape
                                   {:id id :type :svg-raw :name "SVG image" :x 0 :y 0
                                    :width (unchecked-get image "width")
                                    :height (unchecked-get image "height")})]
                    (serialize/serialize-scene! {id svg-shape})
                    (select/use-shape id)
                    (props/set-shape-svg-raw-content svg)
                    (engine/render-shape-raster id 1 :png))
                  (unchecked-get image "bytes"))]
      (engine/store-image! id bytes))))

(defn- visible-shape?
  [objects id]
  (loop [id id]
    (let [shape (get objects id)]
      (cond
        (:hidden shape) false
        (or (nil? shape) (= id uuid/zero)) true
        :else (recur (:parent-id shape))))))

(defn- upload-scene
  [objects opts]
  (serialize/serialize-scene! objects (assoc opts :include-layout? true))
  (doseq [[id shape] objects]
    (when (= :grid (:layout shape))
      (select/use-shape id)
      (layout/set-grid-layout shape)
      (layout/set-layout-data shape))
    (when (and (= :text (:type shape)) (visible-shape? objects id))
      (engine/update-text-layout! id))))

(defn- layout-entries
  [objects]
  (into []
        (keep (fn [[id shape]]
                (cond
                  (not (visible-shape? objects id)) nil
                  (and (= :text (:type shape)) (not= :fixed (:grow-type shape)))
                  (let [size (text-layout/new-size shape (text-layout/get-dimensions id))]
                    (when (and size
                               (or (not (mth/close? (:width size) (:width shape)))
                                   (not (mth/close? (:height size) (:height shape)))))
                      [id {:transform (modifiers/modifiers->transform
                                       (text-layout/resize-modifiers shape size))
                           :kind :child}]))
                  (:layout shape)
                  [id {:transform (matrix/matrix) :kind :parent}])))
        objects))

(defn- layout-change
  [before after]
  (let [tolerance (into {} (map (fn [axis]
                                  [axis (precision/coordinate-tolerance
                                         (map axis (concat (:points before) (:points after))))]))
                        [:x :y])
        deltas (concat (map (fn [[field axis]]
                              [axis (abs (- (get after field) (get before field)))])
                            [[:x :x] [:y :y] [:width :x] [:height :y]])
                       (mapcat (fn [a b] [[:x (abs (- (:x a) (:x b)))]
                                          [:y (abs (- (:y a) (:y b)))]])
                               (:points before) (:points after)))
        changed? (some (fn [[axis delta]]
                         (or (not (js/Number.isFinite delta))
                             (not (mth/close? delta 0 (get tolerance axis)))))
                       deltas)]
    (when (or changed?
              (not= (boolean (:flip-x before)) (boolean (:flip-x after)))
              (not= (boolean (:flip-y before)) (boolean (:flip-y after))))
      {:nodeId (str (:id before)) :name (:name before) :delta (apply max (map second deltas))
       :tolerance tolerance
       :constraints (select-keys before [:layout :layout-item-h-sizing :layout-item-v-sizing :grow-type])
       :before (select-keys before [:x :y :width :height :flip-x :flip-y])
       :after (select-keys after [:x :y :width :height :flip-x :flip-y])})))

(defn- settle-layout
  [objects opts]
  (loop [objects objects pass 0]
    (upload-scene objects opts)
    (let [transforms (geometry/propagate-modifiers (layout-entries objects) false nil)
          next (reduce (fn [objects [id transform]]
                         (update objects id shapes/apply-transform transform)) objects transforms)
          changes (into [] (keep (fn [[id shape]] (layout-change (get objects id) shape))) next)]
      (cond
        (empty? changes) objects
        (< pass 8) (recur next (inc pass))
        :else (throw (ex-info "Shared App layout did not settle"
                              {:code :layout-not-settled :passes (inc pass) :tolerance 0.001
                               :nodes (vec (take 20 (sort-by :delta > changes)))}))))))

(defn- project-request
  [request]
  (let [snapshot (js->clj (unchecked-get request "snapshot") :keywordize-keys true)
        nodes (js->clj (unchecked-get request "nodes") :keywordize-keys true)
        root-id (unchecked-get request "rootId")
        node-ids (js->clj (unchecked-get request "nodeIds") :keywordize-keys true)
        families (into {}
                       (map (fn [family]
                              [(unchecked-get family "fontId")
                               (js->clj (unchecked-get family "variants") :keywordize-keys true)]))
                       (array-seq (unchecked-get request "fontFamilies")))
        {:keys [root-id objects]} (projection/project-render-tree snapshot nodes root-id node-ids)
        objects (into {}
                      (map (fn [[id shape]]
                             [id (cond-> shape
                                   (= :text (:type shape))
                                   (update :content #(normalize-content families %)))]))
                      objects)]
    {:root-id root-id :objects objects}))

(def ^:private last-projection
  "One-shot handoff cache from `describe-request` to `render-request` so
  unchanged requests do not run `js->clj` and `project-render-tree` twice."
  (atom nil))

(defn- visible-shape-ids
  "Returns a set of visible shape ids in O(n) via memoized parent walks."
  [objects]
  (let [memo  (js/Map.)
        check (fn check [id]
                (if (.has memo id)
                  (.get memo id)
                  (let [shape (get objects id)
                        vis   (cond
                                (:hidden shape) false
                                (or (nil? shape) (= id uuid/zero)) true
                                :else (check (:parent-id shape)))]
                    (.set memo id vis)
                    vis)))]
    (persistent!
     (reduce-kv (fn [acc id _]
                  (if (check id) (conj! acc id) acc))
                (transient #{})
                objects))))

(defn collect-visible-image-ids
  "Collects all image asset ids referenced by visible shapes directly from
  shape fills, strokes, image metadata, and text span fills (without a full
  `tree-seq` walk over every nested map)."
  [objects visible?]
  (let [ids    (transient #{})
        add-id (fn [ref]
                 (when-let [id (:id ref)]
                   (conj! ids (str id))))]
    (reduce-kv
     (fn [_ id shape]
       (when (visible? id)
         (when (= :image (:type shape))
           (add-id (:metadata shape)))
         (when-let [fills (:fills shape)]
           (doseq [fill fills]
             (add-id (:fill-image fill))))
         (when-let [strokes (:strokes shape)]
           (doseq [stroke strokes]
             (add-id (:stroke-image stroke))))
         (when (= :text (:type shape))
           (doseq [paragraph (get-in shape [:content :children 0 :children])
                   span      (:children paragraph)
                   fill      (:fills span)]
             (add-id (:fill-image fill))))))
     nil
     objects)
    (persistent! ids)))

(defn describe-request
  [request]
  (let [projected (project-request request)
        {:keys [objects]} projected
        visible?  (visible-shape-ids objects)
        spans     (for [[id shape] objects
                        :when (and (= :text (:type shape)) (visible? id))
                        paragraph (get-in shape [:content :children 0 :children])
                        span (:children paragraph)]
                    {:nodeId (str id) :family (:font-family span (:font-family paragraph)) :fontId (:font-id span (:font-id paragraph "sourcesanspro"))
                     :weight (js/Number (:font-weight span "400"))
                     :style (:font-style span "normal") :text (:text span)})
        text      (apply str (map :text spans))
        fallbacks (map (fn [font]
                         {:fontId (:font-id font) :weight (:weight font)
                          :style (if (zero? (:style font)) "normal" "italic")
                          :isFallback true :isEmoji (boolean (:is-emoji font))})
                       (fonts/fallback-fonts-for-text text))
        faces     (map (fn [span]
                         (assoc span :url (fonts/resolve-ttf-url
                                           (fonts/font-id->uuid (:fontId span))
                                           (:weight span) (if (= "italic" (:style span)) 1 0))))
                       (concat spans fallbacks))
        images    (collect-visible-image-ids objects visible?)]
    (reset! last-projection
            {:request       request
             :snapshot      (unchecked-get request "snapshot")
             :nodes         (unchecked-get request "nodes")
             :root-id       (unchecked-get request "rootId")
             :node-ids      (unchecked-get request "nodeIds")
             :font-families (unchecked-get request "fontFamilies")
             :projected     projected})
    #js {:fonts  (clj->js faces)
         :images (into-array images)}))

(defn- take-cached-projection
  [request]
  (let [cached @last-projection]
    (reset! last-projection nil)
    (let [imgs (unchecked-get request "images")]
      (when (and (some? cached)
                 (identical? (:request cached) request)
                 (identical? (:snapshot cached) (unchecked-get request "snapshot"))
                 (identical? (:nodes cached) (unchecked-get request "nodes"))
                 (identical? (:root-id cached) (unchecked-get request "rootId"))
                 (identical? (:node-ids cached) (unchecked-get request "nodeIds"))
                 (identical? (:font-families cached) (unchecked-get request "fontFamilies"))
                 (or (nil? imgs) (zero? (.-length ^js imgs))))
        (:projected cached)))))

(defn render-request
  [request]
  (let [{:keys [root-id objects]} (or (take-cached-projection request)
                                      (project-request request))]
    (upload-resources request)
    (let [objects (settle-layout objects {:for-export (boolean (unchecked-get request "forExport"))})
          ;; Crop only after text and native layout settle. A seed text box
          ;; may be 10px wide while its actual auto-width text is 120px.
          crop-id (some-> (unchecked-get request "cropNodeId") uuid/parse)
          crop-shape (get objects crop-id)
          objects (if crop-shape
                    (let [bounds (select-keys (rect/points->rect (:points crop-shape))
                                              [:x :y :width :height])
                          holder (get objects root-id)
                          holder (shape/setup-shape
                                  (merge (dissoc holder :points :selrect :transform :transform-inverse)
                                         bounds))]
                      (assoc objects root-id holder))
                    objects)
          _ (when crop-shape (upload-scene objects {:for-export (boolean (unchecked-get request "forExport"))}))
          _limits (when-not (unchecked-get request "measureOnly")
                    (let [bounds (rect/points->rect (:points (get objects root-id)))
                          scale (unchecked-get request "scale")
                          width (js/Math.ceil (* (:width bounds) scale))
                          height (js/Math.ceil (* (:height bounds) scale))]
                      (when (or (> width 8192) (> height 8192)
                                (> (* width height) (* 32 1024 1024)))
                        (throw (ex-info "Rendered image exceeds safety limits"
                                        {:code :render-size-exceeded :width width :height height
                                         :maxDimension 8192 :maxPixels (* 32 1024 1024)
                                         :correction "Reduce --scale or export a selected --element; layout dimensions stay unchanged"})))))
          bytes        (when-not (unchecked-get request "measureOnly")
                         (engine/render-shape-raster root-id (unchecked-get request "scale") :png))
          visible?     (visible-shape-ids objects)
          bounds-js    #js {}
          metrics-js   #js {}
          geometry-js  #js {}]
      (engine/evict-images! engine/image-cache-size)
      (doseq [[id shape] objects]
        (let [id-str (str id)
              r      (rect/points->rect (:points shape))
              geom   #js {:x      (:x shape)
                          :y      (:y shape)
                          :width  (:width shape)
                          :height (:height shape)}]
          (when (contains? shape :flip-x)
            (unchecked-set geom "flip-x" (:flip-x shape)))
          (when (contains? shape :flip-y)
            (unchecked-set geom "flip-y" (:flip-y shape)))
          (unchecked-set bounds-js id-str
                         #js {:x      (:x r)
                              :y      (:y r)
                              :width  (:width r)
                              :height (:height r)})
          (unchecked-set geometry-js id-str geom)
          (when (and (= :text (:type shape)) (visible? id))
            (unchecked-set metrics-js id-str
                           (clj->js (text-layout/get-dimensions id))))))
      #js {:bytes       bytes
           :bounds      bounds-js
           :textMetrics metrics-js
           :geometry    geometry-js})))

(defn- sizing-shape
  "The layout fields of a SmallPen node, as the App's sizing rules read them."
  [id node]
  (let [value (fn [key] (some-> (unchecked-get node key) keyword))]
    {:id id
     :layout (value "layout")
     :layout-flex-dir (value "layout-flex-dir")
     :layout-item-h-sizing (value "layout-item-h-sizing")
     :layout-item-v-sizing (value "layout-item-v-sizing")
     :layout-item-absolute (true? (unchecked-get node "layout-item-absolute"))
     :hidden (false? (unchecked-get node "visible"))
     :shapes (vec (or (some-> (unchecked-get node "children") array-seq) []))}))

(defn fix-sizing
  "Applies the App's flex sizing rules to SmallPen nodes, as the App does
  after a layout edit: `children` lists containers whose children it checks
  (ctl/fix-child-sizing), then `parents` lists containers it checks against
  their children (ctl/fix-parent-sizing). Hidden and absolutely placed
  children take no room in the layout, so a parent is checked against the
  others only, as when shapes are put into a container in the App
  (ctl/change-v-sizing?). Returns {nodeId: {field: value}} for the sizings
  it changed."
  [request]
  (let [nodes   (unchecked-get request "nodes")
        objects (into {} (map (fn [id] [id (sizing-shape id (unchecked-get nodes id))]))
                      (js/Object.keys nodes))
        flex?   (fn [shape] (= :flex (:layout shape)))
        objects (reduce (fn [objects id]
                          (let [parent (get objects id)]
                            (if (flex? parent)
                              (let [children (map objects (:shapes parent))]
                                (reduce (fn [objects child]
                                          (update objects (:id child) #(ctl/fix-flex-child-sizing parent children %)))
                                        objects (filter some? children)))
                              objects)))
                        objects
                        (some-> (unchecked-get request "children") array-seq))
        objects (reduce (fn [objects id]
                          (let [parent (get objects id)]
                            (if (flex? parent)
                              (update objects id ctl/fix-parent-sizing
                                      (->> (:shapes parent) (keep objects) (remove ctl/position-absolute?)))
                              objects)))
                        objects
                        (some-> (unchecked-get request "parents") array-seq))
        before  (fn [id key] (some-> (unchecked-get (unchecked-get nodes id) key) keyword))]
    (clj->js
     (into {}
           (keep (fn [[id shape]]
                   (let [changed (into {}
                                       (keep (fn [key]
                                               (let [value (get shape key)]
                                                 (when (and value (not= value (before id (name key))))
                                                   [(name key) (name value)]))))
                                       [:layout-item-h-sizing :layout-item-v-sizing])]
                     (when (seq changed) [id changed]))))
           objects))))

;; --- OPT-IN RESIDENT SPBS SESSION (INTERNAL HARNESS)

(def ^:private spbs-header-bytes 20)
(def ^:private spbs-max-rows 100000)
(def ^:private spbs-load-flag-clip 1)
(def ^:private spbs-load-flag-root-fill 2)
(def ^:private spbs-load-flag-direct-only 4)

(defn- parse-hex-argb
  [color opacity]
  (when (string? color)
    (let [trimmed (.trim color)]
      (when (.startsWith trimmed "#")
        (let [hex (subs trimmed 1)
              len (count hex)]
          (when (or (= len 6) (= len 8))
            (let [r   (js/parseInt (subs hex 0 2) 16)
                  g   (js/parseInt (subs hex 2 4) 16)
                  b   (js/parseInt (subs hex 4 6) 16)
                  a   (if (= len 8) (/ (js/parseInt (subs hex 6 8) 16) 255.0) 1.0)
                  op  (if (number? opacity) opacity 1.0)]
              (when (and (js/Number.isFinite r)
                         (js/Number.isFinite g)
                         (js/Number.isFinite b)
                         (js/Number.isFinite a)
                         (js/Number.isFinite op))
                (let [eff (js/Math.floor (* (js/Math.max 0 (js/Math.min 1 (* a op))) 255))]
                  (unsigned-bit-shift-right
                   (bit-or (bit-shift-left eff 24)
                           (bit-shift-left (bit-and r 0xff) 16)
                           (bit-shift-left (bit-and g 0xff) 8)
                           (bit-and b 0xff))
                   0))))))))))

(defn- parse-uuid-quartet
  [uuid-str]
  (let [hex (.replaceAll (str uuid-str) "-" "")]
    (when (= 32 (count hex))
      #js [(unsigned-bit-shift-right (js/parseInt (subs hex 0 8) 16) 0)
           (unsigned-bit-shift-right (js/parseInt (subs hex 8 16) 16) 0)
           (unsigned-bit-shift-right (js/parseInt (subs hex 16 24) 16) 0)
           (unsigned-bit-shift-right (js/parseInt (subs hex 24 32) 16) 0)])))

(defn- non-zero-corners?
  [cr]
  (cond
    (number? cr) (not (zero? cr))
    (js/Array.isArray cr) (boolean (some #(and (number? %) (not (zero? %))) (array-seq cr)))
    :else false))

(defn- has-shadow?
  [value]
  (cond
    (nil? value) false
    (js/Array.isArray value) (pos? (.-length ^js value))
    :else true))

(defn- unsupported-node-reason
  [^js node]
  (cond
    (or (= false (unchecked-get node "visible"))
        (= true (unchecked-get node "hidden")))
    "hidden-node"

    (let [rot (unchecked-get node "rotation")]
      (and (number? rot) (not (zero? rot))))
    "rotation"

    (or (true? (unchecked-get node "flip-x"))
        (true? (unchecked-get node "flip-y"))
        (true? (unchecked-get node "flipX"))
        (true? (unchecked-get node "flipY")))
    "flip"

    (some? (unchecked-get node "transform"))
    "transform"

    (some? (unchecked-get node "layout"))
    "layout"

    (let [bm (or (unchecked-get node "blend-mode")
                 (unchecked-get node "blendMode"))]
      (and (some? bm) (not= "normal" bm)))
    "blend-mode"

    (or (some? (unchecked-get node "blur"))
        (some? (unchecked-get node "backgroundBlur"))
        (some? (unchecked-get node "background-blur")))
    "blur"

    (or (has-shadow? (unchecked-get node "shadow"))
        (has-shadow? (unchecked-get node "shadows")))
    "shadow"

    (let [st (unchecked-get node "strokes")]
      (and (js/Array.isArray st) (pos? (.-length ^js st))))
    "strokes"

    (or (non-zero-corners? (unchecked-get node "cornerRadius"))
        (non-zero-corners? (unchecked-get node "corner-radius"))
        (some (fn [k]
                (let [v (unchecked-get node k)]
                  (and (number? v) (not (zero? v)))))
              ["r1" "r2" "r3" "r4"]))
    "corners"

    (or (true? (unchecked-get node "maskedGroup"))
        (true? (unchecked-get node "masked-group")))
    "masked-group"

    (or (true? (unchecked-get node "hide-fill-on-export"))
        (true? (unchecked-get node "hideFillOnExport")))
    "hide-fill-on-export"

    (or (some? (unchecked-get node "bool-type"))
        (some? (unchecked-get node "mediaRef"))
        (some? (unchecked-get node "pathData")))
    "unsupported-geometry"

    (let [grids (unchecked-get node "grids")]
      (and (js/Array.isArray grids) (pos? (.-length ^js grids))))
    "grids"

    :else nil))

(defn- extract-solid-fill
  [fills allow-empty?]
  (let [n (if (js/Array.isArray fills) (.-length ^js fills) 0)]
    (cond
      (zero? n)
      (when allow-empty? {:has-fill false :argb 0})

      (= n 1)
      (let [^js fill (aget fills 0)]
        (when (= "solid" (unchecked-get fill "type"))
          (when-let [argb (parse-hex-argb (unchecked-get fill "color")
                                          (unchecked-get fill "opacity"))]
            {:has-fill true :argb argb})))

      :else nil)))

(defn- renderable-f32?
  [x y w h opacity]
  (and (number? x) (number? y) (number? w) (number? h) (number? opacity)
       (js/Number.isFinite x) (js/Number.isFinite y)
       (js/Number.isFinite w) (js/Number.isFinite h)
       (js/Number.isFinite opacity)
       (>= w 0) (>= h 0) (>= opacity 0) (<= opacity 1)
       (let [[x1 x2] (precision/size-preserving-range x (+ x w))
             [y1 y2] (precision/size-preserving-range y (+ y h))]
         (and (js/Number.isFinite x1) (js/Number.isFinite x2)
              (js/Number.isFinite y1) (js/Number.isFinite y2)
              (js/Number.isFinite (js/Math.fround opacity))))))

(defn check-spbs-eligibility
  "Checks whether a JS `nodes` map and `root-id` satisfy the SPBS v1 flat-board
  contract: one board frame and 1..=100,000 flat, axis-aligned leaf rectangles
  with stable IDs, identity transforms, and one solid fill each."
  [^js nodes root-id]
  (let [^js root (when (and (some? nodes) (some? root-id))
                   (unchecked-get nodes root-id))]
    (cond
      (nil? root)
      {:eligible false :reason "missing-root"}

      (not (or (= "FRAME" (unchecked-get root "type"))
               (= "COMPONENT" (unchecked-get root "type"))))
      {:eligible false :reason (str "unsupported-root-type:" (unchecked-get root "type"))}

      (some? (unsupported-node-reason root))
      {:eligible false :reason (str "root-" (unsupported-node-reason root))}

      (let [op (unchecked-get root "opacity")]
        (and (some? op) (not= 1 op)))
      {:eligible false :reason "root-opacity"}

      (nil? (extract-solid-fill (unchecked-get root "fills") true))
      {:eligible false :reason "root-unsupported-fill"}

      (not (renderable-f32? (or (unchecked-get root "x") 0)
                            (or (unchecked-get root "y") 0)
                            (or (unchecked-get root "width") 0)
                            (or (unchecked-get root "height") 0)
                            1))
      {:eligible false :reason "root-non-renderable-geometry"}

      :else
      (let [^js children (unchecked-get root "children")
            n            (if (js/Array.isArray children) (.-length children) 0)
            total-nodes  (.-length (js/Object.keys nodes))]
        (cond
          (or (< n 1) (> n spbs-max-rows))
          {:eligible false :reason (str "row-count-out-of-range:" n)}

          (not= total-nodes (inc n))
          {:eligible false :reason "extra-or-nested-nodes"}

          :else
          (let [seen (js/Set.)]
            (loop [i 0]
              (if (= i n)
                {:eligible true :reason nil :row-count n}
                (let [cid        (aget children i)
                      ^js child  (unchecked-get nodes cid)
                      ^js ckids  (when (some? child) (unchecked-get child "children"))
                      bad        (when (some? child) (unsupported-node-reason child))]
                  (cond
                    (.has seen cid)
                    {:eligible false :reason "duplicate-child"}

                    (nil? child)
                    {:eligible false :reason "missing-child"}

                    (not= "RECTANGLE" (unchecked-get child "type"))
                    {:eligible false :reason (str "unsupported-child-type:" (unchecked-get child "type"))}

                    (and (js/Array.isArray ckids) (pos? (.-length ckids)))
                    {:eligible false :reason "nested-children"}

                    (some? bad)
                    {:eligible false :reason (str "child-" bad)}

                    (nil? (extract-solid-fill (unchecked-get child "fills") false))
                    {:eligible false :reason "child-unsupported-fill"}

                    (not (renderable-f32? (unchecked-get child "x")
                                          (unchecked-get child "y")
                                          (unchecked-get child "width")
                                          (unchecked-get child "height")
                                          (let [op (unchecked-get child "opacity")]
                                            (if (some? op) op 1))))
                    {:eligible false :reason "child-non-renderable-geometry"}

                    :else
                    (do
                      (.add seen cid)
                      (recur (inc i)))))))))))))

(defn- encode-spbs-load-payload
  [^js nodes root-id ^js node-ids board-handle direct-only? normalize-origin?]
  (let [^js root      (unchecked-get nodes root-id)
        ^js children  (unchecked-get root "children")
        n             (.-length children)
        root-uuid     (parse-uuid-quartet (unchecked-get node-ids root-id))
        root-fill     (extract-solid-fill (unchecked-get root "fills") true)
        clip-content? (not (or (true? (unchecked-get root "show-content"))
                               (true? (unchecked-get root "showContent"))))
        root-x        (if normalize-origin? 0 (or (unchecked-get root "x") 0))
        root-y        (if normalize-origin? 0 (or (unchecked-get root "y") 0))
        board-len     (+ spbs-header-bytes (* 40 n))
        payload-len   (+ 48 board-len (* 20 n))
        payload       (js/Uint8Array. payload-len)
        dv            (js/DataView. (.-buffer payload))
        flags         (bit-or (if clip-content? spbs-load-flag-clip 0)
                              (if (:has-fill root-fill) spbs-load-flag-root-fill 0)
                              (if direct-only? spbs-load-flag-direct-only 0))
        stride        (* 8 n)
        row-uuids     (js/Uint32Array. (* 4 n))
        row-ids       (js/Array. n)]
    (.setUint32 dv 0 serialize/SPBS-ABI-VERSION true)
    (.setUint32 dv 4 flags true)
    (.setUint32 dv 8 (aget root-uuid 0) true)
    (.setUint32 dv 12 (aget root-uuid 1) true)
    (.setUint32 dv 16 (aget root-uuid 2) true)
    (.setUint32 dv 20 (aget root-uuid 3) true)
    (.setFloat32 dv 24 (js/Math.fround root-x) true)
    (.setFloat32 dv 28 (js/Math.fround root-y) true)
    (.setFloat32 dv 32 (js/Math.fround (unchecked-get root "width")) true)
    (.setFloat32 dv 36 (js/Math.fround (unchecked-get root "height")) true)
    (.setUint32 dv 40 (:argb root-fill) true)
    (.setUint32 dv 44 board-len true)
    ;; SPBS v1 board header at byte 48
    (.setUint32 dv 48 0x53425053 true)
    (.setUint8 dv 52 1)
    (.setUint8 dv 53 1)
    (.setUint16 dv 54 0 true)
    (.setUint32 dv 56 (unsigned-bit-shift-right board-handle 0) true)
    (.setUint32 dv 60 0 true)
    (.setUint32 dv 64 n true)
    (let [col-base  (+ 48 spbs-header-bytes)
          uuid-base (+ 48 board-len)
          argb-base (+ uuid-base (* 16 n))]
      (dotimes [i n]
        (let [cid        (aget children i)
              ^js child  (unchecked-get nodes cid)
              q          (parse-uuid-quartet (unchecked-get node-ids cid))
              fill       (extract-solid-fill (unchecked-get child "fills") false)
              op         (let [v (unchecked-get child "opacity")] (if (some? v) v 1.0))
              cell       (+ col-base (* 8 i))
              uoff       (+ uuid-base (* 16 i))]
          (aset row-ids i cid)
          (aset row-uuids (+ (* 4 i) 0) (aget q 0))
          (aset row-uuids (+ (* 4 i) 1) (aget q 1))
          (aset row-uuids (+ (* 4 i) 2) (aget q 2))
          (aset row-uuids (+ (* 4 i) 3) (aget q 3))
          (.setFloat64 dv cell (unchecked-get child "x") true)
          (.setFloat64 dv (+ cell stride) (unchecked-get child "y") true)
          (.setFloat64 dv (+ cell (* 2 stride)) (unchecked-get child "width") true)
          (.setFloat64 dv (+ cell (* 3 stride)) (unchecked-get child "height") true)
          (.setFloat64 dv (+ cell (* 4 stride)) op true)
          (.setUint32 dv uoff (aget q 0) true)
          (.setUint32 dv (+ uoff 4) (aget q 1) true)
          (.setUint32 dv (+ uoff 8) (aget q 2) true)
          (.setUint32 dv (+ uoff 12) (aget q 3) true)
          (.setUint32 dv (+ argb-base (* 4 i)) (:argb fill) true))))
    {:payload   payload
     :root-uuid root-uuid
     :row-ids   row-ids
     :row-uuids row-uuids
     :row-count n}))

(defn- read-spbs-receipt
  []
  (let [^js module wasm/internal-module
        ptr        (h/call module "_spbs_read_receipt")
        heap       (mem/get-heap-u8)
        dv         (js/DataView. (.-buffer heap))
        flags      (.getUint32 dv ptr true)
        err-code   (.getInt32 dv (+ ptr 4) true)
        tok-lo     (.getUint32 dv (+ ptr 8) true)
        tok-hi     (.getUint32 dv (+ ptr 12) true)
        board-id   (.getUint32 dv (+ ptr 16) true)
        revision   (.getUint32 dv (+ ptr 20) true)
        changed    (.getUint32 dv (+ ptr 24) true)
        dirty-rows (.getUint32 dv (+ ptr 28) true)
        val-count  (.getUint32 dv (+ ptr 32) true)
        values     (js/Array. val-count)]
    (dotimes [i val-count]
      (aset values i (.getFloat64 dv (+ ptr 36 (* 8 i)) true)))
    (mem/free)
    #js {:valid      (not (zero? (bit-and flags 2)))
         :replayed   (not (zero? (bit-and flags 1)))
         :errorCode  err-code
         :tokenLo    tok-lo
         :tokenHi    tok-hi
         :boardId    board-id
         :revision   revision
         :changed    changed
         :dirtyRows  dirty-rows
         :values     values}))

(defn- read-spbs-columns
  []
  (let [^js module wasm/internal-module
        ptr        (h/call module "_spbs_read_columns")
        heap       (mem/get-heap-u8)
        dv         (js/DataView. (.-buffer heap))
        len        (.getUint32 dv ptr true)
        bytes      (.slice heap (+ ptr 4) (+ ptr 4 len))]
    (mem/free)
    bytes))

(defn- argb->hex-and-opacity
  [argb]
  (let [a    (unsigned-bit-shift-right argb 24)
        r    (bit-and (unsigned-bit-shift-right argb 16) 0xff)
        g    (bit-and (unsigned-bit-shift-right argb 8) 0xff)
        b    (bit-and argb 0xff)
        hex2 (fn [n]
               (let [s (.toString n 16)]
                 (if (< (.-length s) 2) (str "0" s) s)))]
    #js {:color   (str "#" (hex2 r) (hex2 g) (hex2 b))
         :opacity (if (= a 255) 1 (/ a 255))}))

(defn- read-spbs-meta
  []
  (let [^js module wasm/internal-module]
    (when (fn? (unchecked-get module "_spbs_read_meta"))
      (let [ptr   (h/call module "_spbs_read_meta")
            heap  (mem/get-heap-u8)
            dv    (js/DataView. (.-buffer heap))
            n     (.getUint32 dv ptr true)
            argbs (js/Uint32Array. n)
            flags (js/Uint32Array. n)]
        (dotimes [i n]
          (aset argbs i (.getUint32 dv (+ ptr 4 (* 4 i)) true))
          (aset flags i (.getUint32 dv (+ ptr 4 (* 4 n) (* 4 i)) true)))
        (mem/free)
        {:argbs argbs :flags flags}))))

(defn- materialize-nodes-from-columns
  [^js original-nodes ^js row-ids ^js columns meta]
  (let [dv       (js/DataView. (.-buffer columns) (.-byteOffset columns) (.-byteLength columns))
        n        (.getUint32 dv 16 true)
        stride   (* 8 n)
        argbs    (:argbs meta)
        flags    (:flags meta)
        out      (js/Object.assign #js {} original-nodes)]
    (dotimes [i n]
      (let [cid      (aget row-ids i)
            ^js prev (unchecked-get original-nodes cid)
            cell     (+ spbs-header-bytes (* 8 i))
            patch    #js {:x       (.getFloat64 dv cell true)
                          :y       (.getFloat64 dv (+ cell stride) true)
                          :width   (.getFloat64 dv (+ cell (* 2 stride)) true)
                          :height  (.getFloat64 dv (+ cell (* 3 stride)) true)
                          :opacity (.getFloat64 dv (+ cell (* 4 stride)) true)}]
        (when (some? argbs)
          (let [argb       (aget argbs i)
                ^js parsed (argb->hex-and-opacity argb)]
            (unchecked-set patch "fills"
                           #js [#js {:type    "solid"
                                     :color   (unchecked-get parsed "color")
                                     :opacity (unchecked-get parsed "opacity")}])))
        (when (some? flags)
          (unchecked-set patch "visible" (not (zero? (bit-and (aget flags i) 1)))))
        (aset out cid (js/Object.assign #js {} prev patch))))
    out))

(defn create-spbs-session
  "Creates an internal opt-in resident SPBS session for headless rendering.
  Checks module capabilities and scene eligibility before taking ownership.
  Unsupported scenes fall back to `render-request` with a structured log entry.
  Ambiguous recovery errors throw explicitly and invalidate the session."
  ([]
   (create-spbs-session #js {}))
  ([^js options]
   (let [direct-only? (true? (when (some? options) (unchecked-get options "directOnly")))
         state        (atom {:disposed false
                             :active   false
                             :mode     nil})]
     (letfn [(ensure-alive []
               (when (:disposed @state)
                 (throw (ex-info "SPBS session has been disposed"
                                 {:code :spbs-session-disposed}))))
             (ensure-active []
               (ensure-alive)
               (when-not (:active @state)
                 (throw (ex-info "SPBS session is not active"
                                 {:code :spbs-session-inactive}))))
             (fallback-export [request reason]
               (l/dbg :hint "spbs session fallback to normal export" :reason reason)
               (serialize/reset-spbs-session)
               (swap! state assoc :active false :mode :fallback)
               #js {:mode   "fallback"
                    :reason reason
                    :render (render-request request)})]
       #js {:capabilities
            (fn []
              (let [caps (serialize/get-spbs-capabilities)]
                #js {:available    (:available caps)
                     :directDraw   (:direct-draw caps)
                     :multiOp      (:multi-op caps)
                     :dirtyRepaint (:dirty-repaint caps)
                     :abiVersion   (:abi-version caps)
                     :capabilities (:capabilities caps)}))

            :load
            (fn [^js request]
              (ensure-alive)
              (let [caps    (serialize/get-spbs-capabilities)
                    nodes   (unchecked-get request "nodes")
                    root-id (unchecked-get request "rootId")
                    node-ids (unchecked-get request "nodeIds")
                    handle  (or (unchecked-get request "boardHandle") 1)]
                (cond
                  (not (:available caps))
                  (fallback-export request "missing-spbs-exports")

                  (and direct-only? (not (:direct-draw caps)))
                  (fallback-export request "missing-spbs-direct-exports")

                  :else
                  (let [elig (check-spbs-eligibility nodes root-id)]
                    (if-not (:eligible elig)
                      (fallback-export request (:reason elig))
                      (let [norm-origin? (true? (unchecked-get request "normalizeOrigin"))
                            encoded      (encode-spbs-load-payload nodes root-id node-ids handle direct-only? norm-origin?)
                            ^js payload (:payload encoded)
                            ^js module wasm/internal-module
                            ptr        (h/call module "_alloc_bytes" (.-byteLength payload))
                            _          (.set (mem/get-heap-u8) payload ptr)
                            res-ptr    (h/call module "_spbs_load")
                            heap       (mem/get-heap-u8)
                            rdv        (js/DataView. (.-buffer heap))
                            tok-lo     (.getUint32 rdv res-ptr true)
                            tok-hi     (.getUint32 rdv (+ res-ptr 4) true)
                            board-id   (.getUint32 rdv (+ res-ptr 8) true)
                            revision   (.getUint32 rdv (+ res-ptr 12) true)
                            row-count  (.getUint32 rdv (+ res-ptr 16) true)
                            mode-str   (if direct-only? "direct-d" "integrated-c")]
                        (mem/free)
                        (reset! state {:disposed     false
                                       :active       true
                                       :mode         mode-str
                                       :direct-only  direct-only?
                                       :token-lo     tok-lo
                                       :token-hi     tok-hi
                                       :board-handle board-id
                                       :revision     revision
                                       :row-count    row-count
                                       :root-id      root-id
                                       :root-uuid    (:root-uuid encoded)
                                       :row-ids      (:row-ids encoded)
                                       :row-uuids    (:row-uuids encoded)
                                       :request      request})
                        #js {:mode        mode-str
                             :tokenLo     tok-lo
                             :tokenHi     tok-hi
                             :boardHandle board-id
                             :revision    revision
                             :rowCount    row-count}))))))

            :execute
            (fn [^js script-bytes ^js opts]
              (ensure-active)
              (let [st          @state
                    ^js module  wasm/internal-module
                    op-id       (when (some? opts) (unchecked-get opts "operationId"))
                    op-lo       (unsigned-bit-shift-right (or op-id 0) 0)
                    op-hi       (if (and (some? opts) (some? (unchecked-get opts "operationIdHi")))
                                  (unsigned-bit-shift-right (unchecked-get opts "operationIdHi") 0)
                                  0)
                    exp-rev     (if (and (some? opts) (some? (unchecked-get opts "expectedRevision")))
                                  (unsigned-bit-shift-right (unchecked-get opts "expectedRevision") 0)
                                  (:revision st))
                    tok-lo      (if (and (some? opts) (some? (unchecked-get opts "tokenLo")))
                                  (unsigned-bit-shift-right (unchecked-get opts "tokenLo") 0)
                                  (:token-lo st))
                    tok-hi      (if (and (some? opts) (some? (unchecked-get opts "tokenHi")))
                                  (unsigned-bit-shift-right (unchecked-get opts "tokenHi") 0)
                                  (:token-hi st))
                    ptr         (h/call module "_alloc_bytes" (.-byteLength script-bytes))
                    _           (.set (mem/get-heap-u8) script-bytes ptr)
                    code        (h/call module "_spbs_execute"
                                        tok-lo tok-hi
                                        (:board-handle st)
                                        exp-rev
                                        op-lo op-hi)]
                (cond
                  (= code -101)
                  (do
                    (swap! state assoc :active false)
                    (throw (ex-info "SPBS recovery failed and session was invalidated"
                                    {:code :spbs-recovery-failed :error-code code})))

                  (neg? code)
                  (let [receipt (read-spbs-receipt)]
                    (throw (ex-info "SPBS execution rejected"
                                    {:code :spbs-execute-failed :error-code code :receipt receipt})))

                  :else
                  (let [^js receipt (read-spbs-receipt)]
                    (swap! state assoc :revision (unchecked-get receipt "revision"))
                    receipt))))

            :render
            (fn [scale ^js view-override format-code]
              (ensure-active)
              (let [st         @state
                    sc         (or scale 1)
                    fmt        (if (number? format-code) (unsigned-bit-shift-right format-code 0) 0)
                    ^js module wasm/internal-module
                    vx         (if (some? view-override) (unchecked-get view-override "x") js/NaN)
                    vy         (if (some? view-override) (unchecked-get view-override "y") js/NaN)
                    vw         (if (some? view-override) (unchecked-get view-override "width") js/NaN)
                    vh         (if (some? view-override) (unchecked-get view-override "height") js/NaN)]
                (if (:direct-only st)
                  (let [ptr    (h/call module "_spbs_render_direct_raster"
                                       sc fmt vx vy vw vh)
                        heap   (mem/get-heap-u8)
                        dv     (js/DataView. (.-buffer heap))
                        len    (.getUint32 dv ptr true)
                        w      (.getUint32 dv (+ ptr 4) true)
                        h      (.getUint32 dv (+ ptr 8) true)
                        copied (.slice heap (+ ptr 12) (+ ptr 12 len))
                        drawn  (if (fn? (unchecked-get module "_spbs_last_drawn_rows"))
                                 (unsigned-bit-shift-right (h/call module "_spbs_last_drawn_rows") 0)
                                 0)]
                    (mem/free)
                    #js {:bytes     copied
                         :width     w
                         :height    h
                         :drawnRows drawn
                         :mode      (:mode st)
                         :revision  (:revision st)})
                  (let [^js r  (:root-uuid st)
                        ptr    (h/call module "_render_shape_raster"
                                       (aget r 0) (aget r 1) (aget r 2) (aget r 3)
                                       sc fmt)
                        heap   (mem/get-heap-u8)
                        dv     (js/DataView. (.-buffer heap))
                        len    (.getUint32 dv ptr true)
                        w      (.getUint32 dv (+ ptr 4) true)
                        h      (.getUint32 dv (+ ptr 8) true)
                        copied (.slice heap (+ ptr 12) (+ ptr 12 len))]
                    (mem/free)
                    #js {:bytes     copied
                         :width     w
                         :height    h
                         :drawnRows (:row-count st)
                         :mode      (:mode st)
                         :revision  (:revision st)}))))

            :materialize
            (fn []
              (ensure-active)
              (let [st      @state
                    ^js req (:request st)
                    columns (read-spbs-columns)
                    meta    (read-spbs-meta)]
                (materialize-nodes-from-columns
                 (unchecked-get req "nodes")
                 (:row-ids st)
                 columns
                 meta)))

            :exportWithFallback
            (fn [^js override-request]
              (ensure-active)
              (let [st        @state
                    ^js base  (:request st)
                    columns   (read-spbs-columns)
                    meta      (read-spbs-meta)
                    mat-nodes (materialize-nodes-from-columns
                               (unchecked-get base "nodes")
                               (:row-ids st)
                               columns
                               meta)
                    merged    (if (some? override-request)
                                (js/Object.assign #js {} base override-request #js {:nodes (js/Object.assign #js {} mat-nodes (unchecked-get override-request "nodes"))})
                                (js/Object.assign #js {} base #js {:nodes mat-nodes}))]
                (fallback-export merged "unsupported-operation-exit")))

            :checkEligibility
            (fn [^js nodes root-id]
              (clj->js (check-spbs-eligibility nodes root-id)))

            :dispose
            (fn []
              (when-not (:disposed @state)
                (serialize/reset-spbs-session)
                (reset! state {:disposed true :active false :mode nil})))}))))
