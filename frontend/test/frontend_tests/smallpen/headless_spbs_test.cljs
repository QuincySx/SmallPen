;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns frontend-tests.smallpen.headless-spbs-test
  (:require
   [app.common.render-wasm.wasm :as wasm]
   [app.main.smallpen.headless :as headless]
   [app.main.smallpen.wasm.scene :as scene]
   [cljs.test :as t]))

(defn- make-flat-nodes
  []
  #js {"board" #js {:id "board"
                    :type "FRAME"
                    :x 0 :y 0 :width 400 :height 300
                    :opacity 1
                    :visible true
                    :fills #js [#js {:type "solid" :color "#ffffff" :opacity 1}]
                    :children #js ["r0" "r1"]
                    "show-content" false}
       "r0"    #js {:id "r0"
                    :type "RECTANGLE"
                    :x 10 :y 20 :width 50 :height 40
                    :opacity 1
                    :visible true
                    :fills #js [#js {:type "solid" :color "#ff0000" :opacity 1}]
                    :children #js []}
       "r1"    #js {:id "r1"
                    :type "RECTANGLE"
                    :x 80 :y 30 :width 60 :height 50
                    :opacity 0.5
                    :visible true
                    :fills #js [#js {:type "solid" :color "#0000ff" :opacity 1}]
                    :children #js []}})

(t/deftest spbs-eligibility-accepts-flat-colored-rectangles
  (let [res (headless/check-spbs-eligibility (make-flat-nodes) "board")]
    (t/is (true? (:eligible res)))
    (t/is (= 2 (:row-count res)))))

(t/deftest spbs-eligibility-rejects-text-node
  (let [nodes (make-flat-nodes)]
    (aset (unchecked-get nodes "r1") "type" "TEXT")
    (let [res (headless/check-spbs-eligibility nodes "board")]
      (t/is (false? (:eligible res)))
      (t/is (= "unsupported-child-type:TEXT" (:reason res))))))

(t/deftest spbs-eligibility-rejects-strokes-and-shadows
  (let [nodes-stroke (make-flat-nodes)
        nodes-shadow (make-flat-nodes)]
    (aset (unchecked-get nodes-stroke "r0") "strokes"
          #js [#js {:type "solid" :color "#000000" :width 2}])
    (aset (unchecked-get nodes-shadow "r0") "shadow"
          #js [#js {:offsetX 0 :offsetY 2 :blur 4 :color "#00000033"}])
    (t/is (= "child-strokes" (:reason (headless/check-spbs-eligibility nodes-stroke "board"))))
    (t/is (= "child-shadow" (:reason (headless/check-spbs-eligibility nodes-shadow "board"))))))

(t/deftest spbs-eligibility-rejects-extra-unlinked-nodes
  (let [nodes (make-flat-nodes)]
    (aset nodes "orphan" #js {:id "orphan" :type "RECTANGLE" :x 0 :y 0 :width 10 :height 10})
    (let [res (headless/check-spbs-eligibility nodes "board")]
      (t/is (false? (:eligible res)))
      (t/is (= "extra-or-nested-nodes" (:reason res))))))

(t/deftest spbs-capabilities-reports-unavailable-without-exports
  (let [prev wasm/internal-module]
    (try
      (set! wasm/internal-module #js {})
      (let [caps (scene/get-spbs-capabilities)]
        (t/is (false? (:available caps)))
        (t/is (= 0 (:abi-version caps))))
      (finally
        (set! wasm/internal-module prev)))))

(t/deftest spbs-capabilities-validates-abi-version
  (let [prev wasm/internal-module
        stub (fn [abi caps]
               #js {:_spbs_abi_version  (fn [] abi)
                    :_spbs_capabilities (fn [] caps)
                    :_spbs_load         (fn [] 0)
                    :_spbs_execute      (fn [] 0)
                    :_spbs_read_receipt (fn [] 0)
                    :_spbs_read_columns (fn [] 0)
                    :_spbs_reset        (fn [] 0)})]
    (try
      (set! wasm/internal-module (stub 1 3))
      (let [caps (scene/get-spbs-capabilities)]
        (t/is (true? (:available caps)))
        (t/is (true? (:direct-draw caps)))
        (t/is (= 1 (:abi-version caps))))
      (set! wasm/internal-module (stub 99 3))
      (let [caps (scene/get-spbs-capabilities)]
        (t/is (false? (:available caps)))
        (t/is (= 99 (:abi-version caps))))
      (finally
        (set! wasm/internal-module prev)))))

(t/deftest spbs-session-rejects-operations-after-disposal
  (let [prev wasm/internal-module]
    (try
      (set! wasm/internal-module #js {})
      (let [^js session (headless/create-spbs-session #js {})]
        (.dispose session)
        (t/is (thrown-with-msg? js/Error #"disposed"
                                (.load session #js {:nodes (make-flat-nodes) :rootId "board"})))
        (t/is (thrown-with-msg? js/Error #"disposed"
                                (.render session 1)))
        (t/is (thrown-with-msg? js/Error #"disposed"
                                (.materialize session))))
      (finally
        (set! wasm/internal-module prev)))))

(t/deftest collect-visible-image-ids-covers-all-paint-and-image-slots
  (let [objects {:root   {:id :root :type :frame :parent-id :zero}
                 :rect   {:id :rect :type :rect :parent-id :root
                          :fills   [{:fill-image {:id "img-fill"}}]
                          :strokes [{:stroke-image {:id "img-stroke"}}]}
                 :img    {:id :img :type :image :parent-id :root
                          :metadata {:id "img-meta"}}
                 :txt    {:id :txt :type :text :parent-id :root
                          :content {:children [{:children [{:children [{:fills [{:fill-image {:id "img-span"}}]}]}]}]}}
                 :hidden {:id :hidden :type :rect :parent-id :root :hidden true
                          :fills [{:fill-image {:id "img-hidden"}}]}}
        vis     #{:root :rect :img :txt}]
    (t/is (= #{"img-fill" "img-stroke" "img-meta" "img-span"}
             (headless/collect-visible-image-ids objects vis)))))
